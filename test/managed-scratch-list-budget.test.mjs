import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLocalScratch, formatScratchList, listLocalScratch, listRemoteScratch, recordScratch } from "../server/managed-scratch.mjs";
import { defaultGit } from "../server/team-worktrees.mjs";

function fixture(t) {
  const repoRoot = mkdtempSync(join(tmpdir(), "scratch-list-budget-"));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const root = join(repoRoot, "scratch");
  return { root, repoRoot, project: "P" };
}

test("scratch list shares one Git and size budget across completed, interrupted, and remaining rows", (t) => {
  const opts = fixture(t);
  for (const unit of ["a-done", "b-slow", "c-next", "d-next-review"]) createLocalScratch({ ...opts, unit, branch: unit });
  let now = 100;
  const slow = "b".repeat(40);
  const timeouts = [];
  const sizes = [];
  const git = (args, _cwd, options) => {
    timeouts.push(options?.timeoutMs);
    assert.notEqual(args[0], "fetch", "listing uses local refs");
    if (args.some(arg => arg.includes("a-done"))) return "a".repeat(40);
    if (args.some(arg => arg.includes("b-slow"))) return slow;
    if (args[0] === "merge-base" && args.includes(slow)) {
      now += 100;
      return ""; // Even a positive response at the deadline cannot establish merged state.
    }
    if (args[0] === "merge-base") return "";
    if (args.at(-1) === "refs/heads/master^{commit}") return "1".repeat(40);
    if (args[0] === "worktree" || args[0] === "config") return "";
    throw Object.assign(new Error("missing"), { status: 1 });
  };
  const rows = listLocalScratch({
    ...opts, git, clock: () => now, deadline: 200,
    sizeOf: (path) => {
      sizes.push(path);
      now += 10;
      return { bytes: 42, capped: false };
    },
  });
  assert.equal(rows.find(r => r.unit === "a-done").merged, true);
  for (const unit of ["b-slow", "c-next", "d-next-review"]) {
    const row = rows.find(r => r.unit === unit);
    assert.equal(row.merged, null, unit);
    assert.equal(row.mergedNote, "list-timeout", unit);
  }
  assert.equal(sizes.length, 2);
  assert.ok(timeouts.every(ms => ms > 0 && ms <= 90), JSON.stringify(timeouts));
  assert.match(formatScratchList(rows), /unknown\(list-timeout\)/);
});

test("remote scratch list keeps partial remote rows and labels unchecked records after timeout", async (t) => {
  const opts = fixture(t);
  const host = "test-host";
  recordScratch(opts.root, { ...opts, host, unit: "present", branch: "present", path: "C:\\scratch\\P\\present" });
  recordScratch(opts.root, { ...opts, host, unit: "unchecked", branch: "unchecked", path: "C:\\scratch\\P\\unchecked" });
  const rows = await listRemoteScratch({
    ...opts, host, clock: () => 100, deadline: 2100,
    git: () => assert.fail("no Git after remote timeout"),
    runPs: async (_host, _script, { timeoutSec }) => {
      assert.equal(timeoutSec, 2);
      return { exitCode: 124, stdout: 'VS-SCRATCH {"project":"P","unit":"present","action":"listed","bytes":123}\n' };
    },
  });
  assert.deepEqual(rows.map(r => [r.unit, r.state, r.bytes, r.merged, r.mergedNote]), [
    ["present", undefined, 123, null, "list-timeout"],
    ["unchecked", "unchecked", 0, null, "list-timeout"],
  ]);
});

test("squash ancestry stops at a timed-out base patch-id and keeps subsequent rows unknown", (t) => {
  const opts = fixture(t);
  for (const unit of ["a-squash", "b-next"]) createLocalScratch({ ...opts, unit, branch: unit });
  let now = 100;
  const commands = [];
  const head = "a".repeat(40);
  const base = "1".repeat(40);
  const missing = Object.assign(new Error("missing"), { status: 1 });
  const git = (args, _cwd, options) => {
    commands.push(args[0]);
    now += 5;
    if (args.at(-1) === "refs/heads/master^{commit}") return base;
    if (args.at(-1) === "refs/heads/a-squash^{commit}") return head;
    if (args.at(-1) === `${head}^{tree}`) return "tree";
    if (args[0] === "worktree" || args[0] === "config") return "";
    if (args[0] === "merge-base") {
      if (args[1] === "--is-ancestor") throw missing;
      return base;
    }
    if (args[0] === "cherry") return `+ ${head}`;
    if (args[0] === "diff") return Buffer.from("branch diff\n");
    if (args[0] === "log") return options.buffer ? Buffer.from("base log\n") : "";
    if (args[0] === "patch-id") {
      if (options.input.toString() === "branch diff\n") return "id 0";
      assert.equal(options.input.toString(), "base log\n");
      assert.equal(options.hardTimeout, true);
      assert.equal(options.timeoutMs, 200 - (now - 5));
      throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    }
    throw missing;
  };
  const rows = listLocalScratch({ ...opts, git, clock: () => now, deadline: 200 });
  assert.deepEqual(commands.slice(-3), ["patch-id", "log", "patch-id"]);
  assert.equal(commands.filter(cmd => cmd === "patch-id").length, 2);
  assert.deepEqual(rows.map(r => [r.unit, r.merged, r.mergedNote]), [
    ["a-squash", null, "list-timeout"],
    ["b-next", null, "list-timeout"],
  ]);
});

test("a patch-id child that ignores SIGTERM cannot block on unread stdin", { skip: process.platform === "win32" }, () => {
  let killSignal;
  assert.throws(() => defaultGit(["patch-id", "--stable"], process.cwd(), {
    input: Buffer.alloc(2 << 20),
    timeoutMs: 200,
    exec: (_file, _args, opts) => {
      killSignal = opts.killSignal;
      return execFileSync(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 700)"], opts);
    },
  }), { code: "ETIMEDOUT" });
  assert.equal(killSignal, "SIGKILL");
});
