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
import { ensureMainNodeModules, installedLockMatches, withMainDepsLock } from "../server/deps-sync.mjs";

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

test("adopts without installing when a platform-only optional package is absent", () => {
  const f = fixture();
  const installed = JSON.parse(f.text);
  const optional = "node_modules/@scope/platform-only";
  const entry = {
    version: "1", optional: true,
    os: [process.platform === "darwin" && process.arch === "arm64" ? "linux" : "darwin"], cpu: ["arm64"],
  };
  const lockfileText = JSON.stringify({ packages: {
    ...installed.packages, [optional]: entry,
  } });
  put(join(f.sourceDir, "package-lock.json"), lockfileText);
  put(join(f.dir, ".package-lock.json"), installed);
  mkdirSync(join(f.dir, "foo"));
  mkdirSync(join(f.dir, "@scope/pkg"));
  const matches = () => installedLockMatches({ repoRoot: f.repoRoot, lockfileText });
  assert.equal(matches(), true);

  installed.packages[optional] = { ...entry, version: "2" };
  put(join(f.dir, ".package-lock.json"), installed);
  assert.equal(matches(), false);

  installed.packages[optional] = entry;
  put(join(f.dir, ".package-lock.json"), installed);
  assert.equal(matches(), true);
  put(join(f.repoRoot, optional, "package.json"), { version: "2" });
  assert.equal(matches(), false);
  put(join(f.repoRoot, optional, "package.json"), { version: "1" });
  assert.equal(matches(), true);
  fs.rmSync(join(f.repoRoot, optional), { recursive: true });
  assert.equal(ensureMainNodeModules({ ...f, install: assert.fail }).status, "up-to-date");
});

test("requires absent optional packages unless their platform constraints exclude this host", () => {
  const f = fixture();
  const installed = JSON.parse(f.text);
  const optional = "node_modules/@scope/platform-binding";
  put(join(f.dir, ".package-lock.json"), installed);
  mkdirSync(join(f.dir, "foo"));
  mkdirSync(join(f.dir, "@scope/pkg"));
  const matches = (constraints) => installedLockMatches({
    repoRoot: f.repoRoot,
    lockfileText: JSON.stringify({ packages: {
      ...installed.packages, [optional]: { version: "1", optional: true, ...constraints },
    } }),
  });
  assert.equal(matches({ os: [process.platform], cpu: [process.arch] }), false);
  assert.equal(matches({}), false);
  assert.equal(matches({ os: [`!${process.platform}`] }), true);
  assert.equal(matches({ os: [process.platform], cpu: [process.arch, `!${process.arch}`] }), true);
  const otherPlatform = process.platform === "win32" ? "linux" : "win32";
  assert.equal(matches({ os: [`!${otherPlatform}`] }), false);
});

test("uses libc to check absent optional packages on Linux", () => {
  const f = fixture();
  const installed = JSON.parse(f.text);
  const optional = "node_modules/@scope/libc-binding";
  put(join(f.dir, ".package-lock.json"), installed);
  mkdirSync(join(f.dir, "foo"));
  mkdirSync(join(f.dir, "@scope/pkg"));

  const matches = (libc) => installedLockMatches({
    repoRoot: f.repoRoot,
    libc: "glibc",
    lockfileText: JSON.stringify({ packages: {
      ...installed.packages, [optional]: { version: "1", optional: true, libc },
    } }),
  });
  assert.equal(matches(["musl"]), process.platform === "linux");
  assert.equal(matches(["glibc"]), false);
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
  put(join(f.dir, ".package-lock.json"), { packages: { "node_modules/@scope/pkg": { version: "1" } } });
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

test("adds and removes nested dependencies under an unchanged parent version", () => {
  const f = fixture();
  const foo = "node_modules/foo";
  const bar = "node_modules/bar";
  const nested = `${foo}/node_modules/bar`;
  const hoisted = { [foo]: { version: "1" }, [bar]: { version: "1" } };
  const split = { ...hoisted, [bar]: { version: "2" }, [nested]: { version: "1" } };
  function writeInstall(root, packages) {
    put(join(root, "node_modules/.package-lock.json"), { packages });
    for (const [path, entry] of Object.entries(packages)) {
      put(join(root, path, "package.json"), { name: path.split("/").at(-1), version: entry.version });
    }
  }
  function sync(packages) {
    put(join(f.sourceDir, "package-lock.json"), { packages });
    assert.equal(ensureMainNodeModules({ ...f, install: (stage) => writeInstall(stage, packages) }).status, "synced");
  }
  const version = (path) => JSON.parse(read(join(f.repoRoot, path, "package.json"))).version;
  writeInstall(f.repoRoot, hoisted);
  sync(split);
  assert.equal(version(nested), "1");
  assert.equal(version(bar), "2");
  sync({ ...split, [nested]: { version: "3" } });
  assert.equal(version(nested), "3");
  assert.equal(version(bar), "2");
  sync(hoisted);
  assert.equal(existsSync(join(f.repoRoot, nested)), false);
  assert.equal(version(bar), "1");
});

test("replaces same-version content when resolved or integrity changes, or the installed lock is missing", () => {
  const f = fixture();
  const foo = { name: "foo", version: "1" };
  const path = "node_modules/foo";
  const first = { version: "1", resolved: "https://example.org/first.tgz", integrity: "sha512-first" };
  const changedUrl = { ...first, resolved: "https://example.org/second.tgz" };
  const changedIntegrity = { ...changedUrl, integrity: "sha512-second" };
  put(join(f.repoRoot, path, "package.json"), foo);
  put(join(f.dir, ".package-lock.json"), { packages: { [path]: first } });

  for (const [entry, content] of [[changedUrl, "new URL"], [changedIntegrity, "new integrity"], [changedIntegrity, "unknown prior content"]]) {
    if (content === "unknown prior content") fs.rmSync(join(f.dir, ".package-lock.json"));
    const lockfile = { packages: { [path]: entry } };
    put(join(f.sourceDir, "package-lock.json"), lockfile);
    // Each case starts unstamped, including the install with no hidden lock.
    fs.rmSync(f.stamp, { force: true });
    assert.equal(ensureMainNodeModules({ ...f, install(stage) {
      put(join(stage, "node_modules/.package-lock.json"), lockfile);
      put(join(stage, path, "package.json"), foo);
      put(join(stage, path, "content"), content);
    } }).status, "synced");
    assert.equal(read(join(f.repoRoot, path, "content")), content);
  }
});

test("a worktree lock that stops matching the default during staging cannot publish", () => {
  const f = fixture();
  put(join(f.dir, "foo/package.json"), { version: "1" });
  let allowed = true;
  assert.equal(ensureMainNodeModules({ ...f, allowSync: () => allowed, install(stage) {
    f.install(stage);
    allowed = false;
  } }).status, "skipped");
  assert.equal(read(join(f.dir, "foo/package.json")), '{"version":"1"}');
  assert.equal(existsSync(f.stamp), false);
  assert.deepEqual(readdirSync(f.lockDir), []);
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

for (const { code, persistent } of [
  { code: "EPERM", persistent: false },
  { code: "EBUSY", persistent: true },
]) {
  test(`${code} moving an installed package aside ${persistent ? "rolls back the merge" : "retries successfully"}`, (t) => {
    const f = fixture();
    const foo = join(f.dir, "foo");
    const pending = join(f.dir, ".vs-deps-incomplete");
    put(join(f.dir, "foo/package.json"), { version: "1" });
    put(join(f.dir, "foo/bin.js"), "old");
    put(join(f.dir, "@scope/pkg/package.json"), { version: "0" });
    const oldLock = JSON.stringify({ packages: { "node_modules/foo": { version: "1" } } });
    const oldStamp = createHash("sha256").update(oldLock).digest("hex");
    put(join(f.dir, ".package-lock.json"), oldLock);
    put(f.stamp, oldStamp);
    const rootEntries = readdirSync(f.dir);
    const scopeEntries = readdirSync(join(f.dir, "@scope"));
    const inode = statSync(foo).ino;
    let attempts = 0;
    const rename = fs.renameSync;
    const mock = t.mock.method(fs, "renameSync", (from, to) => {
      if (from === foo && to.startsWith(join(f.dir, ".vs-old-"))) {
        assert.equal(read(join(f.dir, "@scope/pkg/package.json")), '{"version":"1"}');
        attempts++;
        if (persistent || attempts === 1) throw Object.assign(new Error("sharing violation"), { code });
      }
      return rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      if (persistent) {
        assert.throws(() => ensureMainNodeModules({ ...f, logger() {} }), {
          code, message: /Stop the running VibeSquad server and runner.*retry/i,
        });
      } else {
        assert.equal(ensureMainNodeModules(f).status, "synced");
      }
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(existsSync(pending), false);
    assert.deepEqual(readdirSync(f.lockDir), []);
    if (persistent) {
      assert.equal(attempts, 3);
      assert.deepEqual(readdirSync(f.dir), rootEntries);
      assert.deepEqual(readdirSync(join(f.dir, "@scope")), scopeEntries);
      assert.equal(statSync(foo).ino, inode);
      assert.equal(read(join(foo, "bin.js")), "old");
      assert.equal(read(join(f.dir, "@scope/pkg/package.json")), '{"version":"0"}');
      assert.equal(read(f.stamp), oldStamp);
      assert.equal(read(join(f.dir, ".package-lock.json")), oldLock);
      assert.equal(installedLockMatches({ repoRoot: f.repoRoot, lockfileText: oldLock }), true);
      assert.equal(ensureMainNodeModules(f).status, "synced");
    } else {
      assert.equal(attempts, 2);
    }
    assert.equal(read(join(foo, "bin.js")), "new");
  });
}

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

test("w27-l1: withMainDepsLock passes checkProcessStart:true so a reused PID cannot hold a stale lock", () => {
  const { repoRoot, lockDir } = fixture();
  const lockFile = `${join(lockDir, createHash("sha256").update(realpathSync(repoRoot)).digest("hex"))}.lock`;
  // Simulate a stale lock left behind before a reboot whose PID now belongs to a live unrelated process (process.ppid).
  put(lockFile, { pid: process.ppid, startedAt: Date.now(), token: "reused-pid", processStart: "stale-boot/1" });
  let recorded = null;
  const out = withMainDepsLock(repoRoot, (lock) => {
    recorded = JSON.parse(read(lock.file));
    return "acquired";
  }, { lockDir, timeoutMs: 80 });
  assert.equal(out, "acquired");
  assert.equal(recorded?.pid, process.pid);
  assert.ok(typeof recorded?.processStart === "string" && recorded.processStart.length > 0, "lock must record processStart");
});
