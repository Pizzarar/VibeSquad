// idea-1393: follow-ups to the idea-1219 Windows git timeout wrapper (server/team-worktrees.mjs + server/win-git-runner.mjs).
// 1) Exit 124 from win-git-runner maps to ETIMEDOUT even if the marker file could not be written.
// 2) Outer backstop timeout kills the whole git/wrapper process tree instead of leaving git's children alive.
// 3) Signal-terminated git preserves the signal (re-raise on POSIX, 128+n on win32) instead of flattening to exit 1.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { defaultGit } from "../server/team-worktrees.mjs";

test("idea-1393 #1: win32 exit 124 maps to ETIMEDOUT even when timeout marker was never written", () => {
  const err = Object.assign(new Error("Command failed"), { status: 124, pid: 4242 });
  assert.throws(
    () =>
      defaultGit(["status"], "/fake/repo", {
        platform: "win32",
        timeoutMs: 500,
        exec: () => {
          throw err;
        },
        unlink: () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      }),
    (e) => e === err && e.code === "ETIMEDOUT" && e.killed === true,
  );

  // Normal non-zero exit (not 124, no marker) is NOT rewritten to ETIMEDOUT.
  const err128 = Object.assign(new Error("Command failed"), { status: 128, pid: 4243 });
  assert.throws(
    () =>
      defaultGit(["rev-parse", "--verify", "nope"], "/fake/repo", {
        platform: "win32",
        timeoutMs: 500,
        exec: () => {
          throw err128;
        },
        unlink: () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      }),
    (e) => e === err128 && e.code !== "ETIMEDOUT" && e.status === 128,
  );
});
