// idea-1393: follow-ups to the idea-1219 Windows git timeout wrapper (server/team-worktrees.mjs + server/win-git-runner.mjs).
// 1) Exit 124 from win-git-runner maps to ETIMEDOUT even if the marker file could not be written.
// 2) Outer backstop timeout kills the whole git/wrapper process tree instead of leaving git's children alive.
// 3) Signal-terminated git preserves the signal (re-raise on POSIX, 128+n on win32) instead of flattening to exit 1.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { defaultGit } from "../server/team-worktrees.mjs";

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

test("idea-1393 #2: win32 outer backstop timeout tree-kills both git pid (from marker) and wrapper pid", () => {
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
        kill: (pids, opts) => calls.push({ pids, opts }),
      }),
    (e) => e === backstopErr && e.code === "ETIMEDOUT",
  );
  assert.deepEqual(calls, [{ pids: [8888, 7777], opts: { sync: true, platform: "win32" } }]);
  assert.equal(unlinked.length, 1, "marker cleaned up in finally");

  // Backstop fires before git spawned (no marker): still tree-kills the wrapper pid.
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
        kill: (pids, opts) => calls2.push({ pids, opts }),
      }),
    (e) => e === backstopErr2 && e.code === "ETIMEDOUT",
  );
  assert.deepEqual(calls2, [{ pids: [7778], opts: { sync: true, platform: "win32" } }]);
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
