// idea-1393: follow-ups to the idea-1219 Windows git timeout wrapper (server/team-worktrees.mjs + server/win-git-runner.mjs).
// 1) Exit 124 from win-git-runner maps to ETIMEDOUT even if the marker file could not be written.
// 2) Outer backstop timeout kills the whole git/wrapper process tree instead of leaving git's children alive.
// 3) Signal-terminated git preserves the signal (re-raise on POSIX, 128+n on win32) instead of flattening to exit 1.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { defaultGit, findWin32Orphans } from "../server/team-worktrees.mjs";
import { exitForSignal, runWinGit } from "../server/win-git-runner.mjs";

const WIN_GIT_RUNNER = resolve(import.meta.dirname, "..", "server", "win-git-runner.mjs");

const git = (args, cwd) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 30_000 }).trim();

function withTmp(fn) {
  const root = mkdtempSync(join(tmpdir(), "vs-wingit1393-"));
  const done = () => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  try {
    return fn(root);
  } finally {
    done();
  }
}

test("idea-1393 #1: win32 exit 124 maps to ETIMEDOUT even when timeout marker was never written", () => {
  const err = Object.assign(new Error("Command failed"), { status: 124, pid: 4242 });
  const killed = [];
  assert.throws(
    () =>
      defaultGit(["status"], "/fake/repo", {
        platform: "win32",
        timeoutMs: 500,
        exec: () => {
          throw err;
        },
        kill: (pids, opts) => killed.push({ pids, opts }),
        readFile: () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        unlink: () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      }),
    (e) => e === err && e.code === "ETIMEDOUT" && e.killed === true,
  );
  assert.equal(killed.length, 0, "wrapper exit 124 already tree-killed git");

  // Even if marker still has stale pid:<n> (spawn wrote it, timeout overwrite failed), exit 124 maps to ETIMEDOUT.
  const errStale = Object.assign(new Error("Command failed"), { status: 124, pid: 4244 });
  assert.throws(
    () =>
      defaultGit(["status"], "/fake/repo", {
        platform: "win32",
        timeoutMs: 500,
        exec: () => {
          throw errStale;
        },
        kill: (pids, opts) => killed.push({ pids, opts }),
        readFile: () => "pid:9999",
        unlink: () => {},
      }),
    (e) => e === errStale && e.code === "ETIMEDOUT" && e.killed === true,
  );

  // Normal non-zero exit (not 124, no ETIMEDOUT marker) is NOT rewritten to ETIMEDOUT.
  const err128 = Object.assign(new Error("Command failed"), { status: 128, pid: 4243 });
  assert.throws(
    () =>
      defaultGit(["rev-parse", "--verify", "nope"], "/fake/repo", {
        platform: "win32",
        timeoutMs: 500,
        exec: () => {
          throw err128;
        },
        readFile: () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        unlink: () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      }),
    (e) => e === err128 && e.code !== "ETIMEDOUT" && e.status === 128,
  );
});

test("idea-1393 #2: win32 outer backstop timeout tree-kills git pid (from marker), wrapper pid, and surviving Win32_Process orphans", () => {
  const calls = [];
  const unlinked = [];
  const backstopErr = Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT", pid: 7777 });
  assert.throws(
    () =>
      defaultGit(["status"], "/fake/repo", {
        platform: "win32",
        timeoutMs: 500,
        exec: () => {
          throw backstopErr;
        },
        readFile: () => "pid:8888",
        unlink: (p) => unlinked.push(p),
        findOrphans: (roots) => {
          assert.deepEqual(roots, [8888, 7777]);
          return [9001, 9002];
        },
        kill: (pids, opts) => calls.push({ pids, opts }),
      }),
    (e) => e === backstopErr && e.code === "ETIMEDOUT",
  );
  assert.deepEqual(calls, [{ pids: [8888, 7777, 9001, 9002], opts: { sync: true, platform: "win32" } }]);
  assert.equal(unlinked.length, 1, "marker cleaned up in finally");

  // Backstop fires before git spawned (no marker): still tree-kills the wrapper pid and any orphans.
  const calls2 = [];
  const backstopErr2 = Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT", pid: 7778 });
  assert.throws(
    () =>
      defaultGit(["status"], "/fake/repo", {
        platform: "win32",
        timeoutMs: 500,
        exec: () => {
          throw backstopErr2;
        },
        readFile: () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        unlink: () => {},
        findOrphans: () => [],
        kill: (pids, opts) => calls2.push({ pids, opts }),
      }),
    (e) => e === backstopErr2 && e.code === "ETIMEDOUT",
  );
  assert.deepEqual(calls2, [{ pids: [7778], opts: { sync: true, platform: "win32" } }]);

  // findWin32Orphans walks dead-parent chains (e.g. dead cmd\git.exe 28008 -> mingw64 git 46376 -> sh 10620 -> sleep 13536).
  const orphans = findWin32Orphans([28008, 25172], () => ({
    stdout: ["46376 28008", "10620 46376", "13536 10620", "99999 1", "bad line"].join("\r\n"),
  }));
  assert.deepEqual(orphans, [46376, 10620, 13536]);
});

test(
  "idea-1393 #2 (win32 real): outer backstop firing before wrapper timer still kills git's grandchild so worktree removal succeeds",
  { skip: process.platform !== "win32" && "win32-only real backstop test" },
  () =>
    withTmp((root) => {
      const repo = join(root, "repo");
      const wt = join(root, "wt");
      mkdirSync(repo, { recursive: true });
      git(["init", "-q", "-b", "main"], repo);
      git(["config", "user.email", "t@example.invalid"], repo);
      git(["config", "user.name", "t"], repo);
      writeFileSync(join(repo, "README.md"), "base\n");
      git(["add", "README.md"], repo);
      git(["commit", "-q", "-m", "init"], repo);
      git(["worktree", "add", "-q", "-b", "win-backstop", wt, "HEAD"], repo);

      const pidFile = join(root, "grandchild.pid");
      const holdScript = join(root, "hold-wt.mjs");
      writeFileSync(
        holdScript,
        [`import { writeFileSync } from "node:fs";`, `writeFileSync(process.argv[2], String(process.pid));`, `setTimeout(() => {}, 60_000);`].join("\n"),
      );
      const posix = (p) => p.replace(/\\/g, "/");
      const alias = `!"${posix(process.execPath)}" "${posix(holdScript)}" "${posix(pidFile)}"`;
      // Inner wrapper timeout = 10_000ms, outer backstop = 10_000 + (-8_500) = 1_500ms -> forces the outer backstop to fire first!
      assert.throws(
        () => defaultGit(["-c", `alias.hold=${alias}`, "hold"], wt, { timeoutMs: 10_000, backstopExtraMs: -8_500 }),
        (e) => e?.code === "ETIMEDOUT",
      );
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      assert.ok(pid > 1, "grandchild spawned and recorded its pid");
      const alive = () => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const end = Date.now() + 3000;
      while (alive() && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      const stillAlive = alive();
      if (stillAlive) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      assert.equal(stillAlive, false, "grandchild killed by backstop tree-kill");
      defaultGit(["worktree", "remove", "--force", wt], repo);
      assert.equal(existsSync(wt), false, "worktree dir removed cleanly without EPERM");
    }),
);

test("idea-1393 #3: win-git-runner preserves signal on child death (re-raise on POSIX, 128+n on win32, never collapses to 1)", () => {
  const makeFakeChild = (pid = 5001) => Object.assign(new EventEmitter(), { pid });

  // win32: SIGTERM -> 143 (128+15), SIGKILL -> 137 (128+9), unknown -> 128; never calls process.kill (which exits 1 on win32)
  for (const [sig, expected] of [
    ["SIGTERM", 143],
    ["SIGKILL", 137],
    ["SIGINT", 130],
    ["SIGUNKNOWN", 128],
  ]) {
    const child = makeFakeChild(5010);
    const exits = [];
    const kills = [];
    const writes = [];
    const unlinks = [];
    runWinGit({
      timeoutMs: 5000,
      markerPath: "/tmp/fake.flag",
      gitArgs: ["status"],
      spawnImpl: () => child,
      writeFile: (p, d) => writes.push([p, d]),
      unlink: (p) => unlinks.push(p),
      exit: (c) => exits.push(c),
      kill: (p, s) => kills.push([p, s]),
      platform: "win32",
      pid: 9000,
      signals: { SIGINT: 2, SIGKILL: 9, SIGTERM: 15 },
    });
    assert.deepEqual(writes, [["/tmp/fake.flag", "pid:5010"]]);
    child.emit("exit", null, sig);
    assert.deepEqual(kills, [], `win32 must not call process.kill for ${sig}`);
    assert.deepEqual(exits, [expected], `win32 ${sig} -> ${expected}`);
    assert.deepEqual(unlinks, ["/tmp/fake.flag"]);
  }

  // POSIX: re-raises signal via kill(pid, signal); if kill returns without dying, falls back to 128+n (not 1).
  {
    const child = makeFakeChild(5020);
    const exits = [];
    const kills = [];
    runWinGit({
      timeoutMs: 5000,
      markerPath: "/tmp/fake2.flag",
      gitArgs: ["status"],
      spawnImpl: () => child,
      writeFile: () => {},
      unlink: () => {},
      exit: (c) => exits.push(c),
      kill: (p, s) => kills.push([p, s]),
      platform: "linux",
      pid: 9001,
      signals: { SIGTERM: 15 },
    });
    child.emit("exit", null, "SIGTERM");
    assert.deepEqual(kills, [[9001, "SIGTERM"]]);
    assert.deepEqual(exits, [143]);
  }

  // Normal exit codes (0, 128) still pass through unchanged.
  for (const code of [0, 1, 128]) {
    const child = makeFakeChild(5030);
    const exits = [];
    runWinGit({
      timeoutMs: 5000,
      markerPath: "/tmp/fake3.flag",
      gitArgs: ["status"],
      spawnImpl: () => child,
      writeFile: () => {},
      unlink: () => {},
      exit: (c) => exits.push(c),
      platform: "win32",
    });
    child.emit("exit", code, null);
    assert.deepEqual(exits, [code]);
  }

  // exitForSignal direct check with unknown signal on POSIX (kill throws -> fallback 128).
  const fallbackExits = [];
  exitForSignal("SIGNOPE", {
    platform: "linux",
    pid: 9002,
    kill: () => {
      throw new Error("EINVAL");
    },
    exit: (c) => fallbackExits.push(c),
    signals: { SIGTERM: 15 },
  });
  assert.deepEqual(fallbackExits, [128]);
});

test(
  "idea-1393 #3 (POSIX real): killing git with SIGTERM makes win-git-runner die with SIGTERM (not exit 1)",
  { skip: process.platform === "win32" && "POSIX real signal re-raise test" },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "vs-wingit1393-sig-"));
    try {
      const repo = join(root, "repo");
      mkdirSync(repo, { recursive: true });
      git(["init", "-q", "-b", "main"], repo);
      const marker = join(root, "marker.flag");
      const wrapper = spawn(process.execPath, [WIN_GIT_RUNNER, "15000", marker, "-c", "alias.slp=!sleep 30", "slp"], {
        cwd: repo,
        stdio: "ignore",
      });
      const deadline = Date.now() + 5000;
      let gitPid = null;
      while (Date.now() < deadline) {
        try {
          const m = /^pid:(\d+)$/.exec(readFileSync(marker, "utf8").trim());
          if (m) {
            gitPid = Number(m[1]);
            break;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(gitPid && gitPid > 1, "win-git-runner wrote git pid to marker");
      process.kill(gitPid, "SIGTERM");
      const res = await new Promise((resolveExit) => wrapper.once("exit", (code, signal) => resolveExit({ code, signal })));
      assert.equal(res.signal, "SIGTERM", `expected SIGTERM, got ${JSON.stringify(res)}`);
      assert.equal(res.code, null);
      assert.equal(existsSync(marker), false, "marker unlinked on signal exit");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
