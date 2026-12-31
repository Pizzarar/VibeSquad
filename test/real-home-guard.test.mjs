import "./setup/hermetic.mjs";
// Under a test runner nothing reads the developer's real ~/.vibesquad teams.json or talks to the real runner,
// even when a test forgot to set VIBESQUAD_HOME / VIBESQUAD_IGNORE_HOME_TEAMS.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isForbiddenRealHome, underTestRunner } from "../server/test-guard.mjs";
import { homeTeamsFilePath, resolveTeamsFilePath } from "../server/teams-file.mjs";
import { RunnerClient, readDiscovery, runnerHome } from "../server/backend/runner-client.mjs";
import { appendLog as appendHookLog } from "../server/hooks/agent-duties.ts";
import { logDriftMetric } from "../server/bug-lane-backfill.mjs";
import { appendVsLogEntry } from "../server/brainstorm.mjs";
import { teamLogWriter } from "../runner/server.mjs";

const real = path.join(os.homedir(), ".vibesquad");

test("idea-2618: CLI operands are not test execution evidence", () => {
  const cli = ["node", "cli/vs.mjs", "task", "set", "u1"];
  for (const args of [
    ["--files", "server/providers-catalog.mjs,test/providers-catalog.test.mjs"],
    ["--done-check", "node --test test/providers-catalog.test.mjs"],
    ["--test"],
    ["test/example.test.js"],
  ]) {
    assert.equal(underTestRunner({}, [...cli, ...args], []), false, args.join(" "));
  }
});

test("guard detects direct test scripts, Node runner flags and runner environments", () => {
  assert.ok(underTestRunner({}, ["node", "/repo/test/direct.test.mjs", "arg"], []));
  assert.ok(underTestRunner({}, ["node", "C:\\repo\\direct.test.cjs"], []));
  assert.ok(underTestRunner({}, ["node", "test/plain.mjs"], ["--test", "--experimental-test-isolation=none"]));
  assert.ok(underTestRunner({}, ["node"], ["--test-isolation=none"]));
  for (const env of [{ NODE_TEST_CONTEXT: "child-v8" }, { VITEST: "true" }, { NODE_ENV: "test" }]) {
    assert.ok(underTestRunner(env, ["node", "cli/vs.mjs"], []));
  }
});

test("guard: real home is forbidden under the test runner, temp homes are not, VS_ALLOW_REAL_HOME opts out", () => {
  assert.ok(underTestRunner());
  assert.ok(isForbiddenRealHome(real));
  assert.ok(isForbiddenRealHome(path.join(real, "runner")));
  assert.ok(!isForbiddenRealHome(path.join(os.tmpdir(), "x", ".vibesquad")));
  assert.ok(!isForbiddenRealHome(real, { NODE_TEST_CONTEXT: "child-v8", VS_ALLOW_REAL_HOME: "1" }));
  assert.ok(!isForbiddenRealHome(real, {}));
});

test("idea-1383: '..tmp' children inside VS_TEST_REAL_HOME are forbidden while siblings outside are allowed", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "vs-guard-1383-"));
  const home = path.join(parent, ".vibesquad");
  const prev = process.env.VS_TEST_REAL_HOME;
  process.env.VS_TEST_REAL_HOME = home;
  try {
    assert.ok(isForbiddenRealHome(home));
    assert.ok(isForbiddenRealHome(path.join(home, "..tmp")));
    assert.ok(isForbiddenRealHome(path.join(home, "..tmp", "sub")));
    assert.ok(!isForbiddenRealHome(`${home}2`));
    assert.ok(!isForbiddenRealHome(path.join(parent, "..tmp")));
    assert.ok(!isForbiddenRealHome(parent));
  } finally {
    prev === undefined ? delete process.env.VS_TEST_REAL_HOME : (process.env.VS_TEST_REAL_HOME = prev);
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("guard resolves symlinks into the real home for existing and missing targets", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vs-guard-links-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "real-home");
  fs.mkdirSync(home);
  const existing = path.join(home, "existing");
  fs.writeFileSync(existing, "");
  const alias = path.join(dir, "alias");
  fs.symlinkSync(home, alias, "junction");
  t.mock.property(process, "env", { ...process.env, VS_TEST_REAL_HOME: home, VS_ALLOW_REAL_HOME: "0" });

  assert.ok(isForbiddenRealHome(path.join(alias, "existing")));
  assert.ok(isForbiddenRealHome(path.join(alias, "missing-dir", "missing-file")));
  assert.ok(!isForbiddenRealHome(path.join(dir, "outside", "missing-file")));

  const dangling = path.join(dir, "dangling");
  fs.symlinkSync(path.join(home, "missing-dir"), dangling, "junction");
  assert.ok(isForbiddenRealHome(dangling));

  process.env.VS_TEST_REAL_HOME = alias;
  assert.ok(isForbiddenRealHome(existing));
});

test("teams-file never resolves to the real home teams.json when VIBESQUAD_HOME is unset", () => {
  const prev = { h: process.env.VIBESQUAD_HOME, i: process.env.VIBESQUAD_IGNORE_HOME_TEAMS, t: process.env.VIBESQUAD_TEAMS_FILE };
  delete process.env.VIBESQUAD_HOME;
  delete process.env.VIBESQUAD_IGNORE_HOME_TEAMS;
  delete process.env.VIBESQUAD_TEAMS_FILE;
  try {
    assert.equal(homeTeamsFilePath(), path.join(path.resolve(real), "teams.json"));
    assert.notEqual(resolveTeamsFilePath(path.join(os.tmpdir(), "no-such-root")), homeTeamsFilePath());
  } finally {
    for (const [k, v] of [["VIBESQUAD_HOME", prev.h], ["VIBESQUAD_IGNORE_HOME_TEAMS", prev.i], ["VIBESQUAD_TEAMS_FILE", prev.t]]) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});

test("runner client on the real home: no discovery, no request, no start", async () => {
  assert.equal(readDiscovery(path.join(real, "runner")), null);
  const prev = process.env.VIBESQUAD_HOME;
  delete process.env.VIBESQUAD_HOME;
  try {
    assert.equal(runnerHome(), path.join(real, "runner"));
    let fetched = 0;
    let spawned = 0;
    const rc = new RunnerClient({ fetchImpl: async () => (fetched++, { ok: true, json: async () => ({}) }), spawnImpl: () => (spawned++, { unref() {} }) });
    await assert.rejects(rc.requireRunning(), { code: "RUNNER_DOWN" });
    await assert.rejects(rc.request("GET", "/agents"), { message: /not running/ });
    await assert.rejects(rc.startOwned(), /real home/);
    assert.deepEqual([fetched, spawned], [0, 0]);
  } finally {
    prev === undefined ? delete process.env.VIBESQUAD_HOME : (process.env.VIBESQUAD_HOME = prev);
  }
});

test("CLI pin changes skip both logs in the real home unless explicitly allowed", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vs-cli-log-guard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home");
  const teamsFile = path.join(dir, "teams.json");
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, "local-token"), "a".repeat(64));
  fs.writeFileSync(teamsFile, JSON.stringify({ teams: [{
    id: "vibesquad", name: "VibeSquad", paths: [], lanes: [
      { id: "vibesquad", name: "VibeSquad", hub: true, state: "pinned" },
      { id: "art", name: "Art", state: "pinned" },
    ],
  }] }));
  const run = (verb, allow) => {
    const result = spawnSync(process.execPath, ["cli/vs.mjs", "pin", verb, "art", "--team", "vibesquad"], {
      cwd: path.join(import.meta.dirname, ".."),
      env: { PATH: process.env.PATH, NODE_ENV: "test", VIBESQUAD_HOME: home, VIBESQUAD_ROOT: dir,
        VIBESQUAD_TEAMS_FILE: teamsFile, VS_TEST_REAL_HOME: home, VS_ALLOW_REAL_HOME: allow },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
  };
  run("hide", "0");
  for (const subdir of ["teams", "logs"]) assert.equal(fs.existsSync(path.join(home, subdir)), false, subdir);
  run("unhide", "1");
  for (const file of ["teams/vibesquad/log.jsonl", "logs/vibesquad--art.jsonl"]) {
    const entry = JSON.parse(fs.readFileSync(path.join(home, file), "utf8"));
    assert.match(entry.text, /^vs pin unhide Art/);
  }
});

test("runner teamLogWriter skips both logs in the real home", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vs-runner-log-guard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const realHome = path.join(dir, "real");
  const prevReal = process.env.VS_TEST_REAL_HOME;
  const prevAllow = process.env.VS_ALLOW_REAL_HOME;
  t.after(() => {
    if (prevReal === undefined) delete process.env.VS_TEST_REAL_HOME; else process.env.VS_TEST_REAL_HOME = prevReal;
    if (prevAllow === undefined) delete process.env.VS_ALLOW_REAL_HOME; else process.env.VS_ALLOW_REAL_HOME = prevAllow;
  });
  process.env.VS_TEST_REAL_HOME = realHome;
  delete process.env.VS_ALLOW_REAL_HOME;
  const write = teamLogWriter(realHome);
  const entry = { team: "t", lane: "l", text: "runner metric" };
  write(entry);
  assert.equal(fs.existsSync(realHome), false);
  process.env.VS_ALLOW_REAL_HOME = "1";
  write(entry);
  for (const file of ["teams/t/log.jsonl", "logs/t--l.jsonl"]) {
    assert.equal(JSON.parse(fs.readFileSync(path.join(realHome, file), "utf8")).text, entry.text);
  }
});

test("runner teamLogWriter skips both logs when a destination path under a temp home symlinks into the real home", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vs-runner-log-symlink-guard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const realHome = path.join(dir, "real");
  const testHome = path.join(dir, "test-home");
  fs.mkdirSync(realHome);
  fs.mkdirSync(testHome);
  const prevReal = process.env.VS_TEST_REAL_HOME;
  const prevAllow = process.env.VS_ALLOW_REAL_HOME;
  t.after(() => {
    if (prevReal === undefined) delete process.env.VS_TEST_REAL_HOME; else process.env.VS_TEST_REAL_HOME = prevReal;
    if (prevAllow === undefined) delete process.env.VS_ALLOW_REAL_HOME; else process.env.VS_ALLOW_REAL_HOME = prevAllow;
  });
  process.env.VS_TEST_REAL_HOME = realHome;
  delete process.env.VS_ALLOW_REAL_HOME;
  const write = teamLogWriter(testHome);
  const entry = { team: "t", lane: "l", text: "symlinked runner metric" };

  const logsTarget = path.join(realHome, "logs");
  const logsLink = path.join(testHome, "logs");
  fs.mkdirSync(logsTarget);
  fs.symlinkSync(logsTarget, logsLink, "junction");
  write(entry);
  assert.equal(fs.existsSync(path.join(logsTarget, "t--l.jsonl")), false);
  assert.equal(fs.existsSync(path.join(testHome, "teams", "t", "log.jsonl")), false);
  fs.unlinkSync(logsLink);

  const teamsTarget = path.join(realHome, "teams");
  const teamsLink = path.join(testHome, "teams");
  fs.mkdirSync(teamsTarget);
  fs.symlinkSync(teamsTarget, teamsLink, "junction");
  write(entry);
  assert.equal(fs.existsSync(path.join(testHome, "logs", "t--l.jsonl")), false);
  assert.equal(fs.existsSync(path.join(teamsTarget, "t", "log.jsonl")), false);
});

test("shared log writers never write into the real home under the test runner unless VS_ALLOW_REAL_HOME=1", (t) => {
  const fakeRealHome = fs.mkdtempSync(path.join(os.tmpdir(), "vs-log-guard-"));
  const prevReal = process.env.VS_TEST_REAL_HOME;
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevAllow = process.env.VS_ALLOW_REAL_HOME;
  process.env.VS_TEST_REAL_HOME = fakeRealHome;
  process.env.VIBESQUAD_HOME = fakeRealHome;
  delete process.env.VS_ALLOW_REAL_HOME;
  try {
    const warn = t.mock.method(console, "warn", () => {});
    appendHookLog("t", { agent: "plugin", lane: "l", type: "metric", text: "blocked hook log" });
    appendHookLog("other", { agent: "plugin", lane: "l", type: "metric", text: "another blocked hook log" });
    assert.equal(fs.existsSync(path.join(fakeRealHome, "teams", "t", "log.jsonl")), false);
    assert.equal(fs.existsSync(path.join(fakeRealHome, "teams", "other", "log.jsonl")), false);
    assert.equal(warn.mock.callCount(), 1);
    assert.match(warn.mock.calls[0].arguments[0], /skipped.*HOME.*VIBESQUAD_HOME/i);

    logDriftMetric({ id: "t", lanes: [{ id: "l", hub: true }] }, "blocked drift log", fakeRealHome);
    assert.equal(fs.existsSync(path.join(fakeRealHome, "teams", "t", "log.jsonl")), false);
    assert.equal(fs.existsSync(path.join(fakeRealHome, "logs", "t--l.jsonl")), false);

    const res = appendVsLogEntry({ teamId: "t", laneId: "l", agent: "lead", type: "handoff", text: "blocked handoff log" });
    assert.equal(res.skipped, true);
    assert.equal(fs.existsSync(path.join(fakeRealHome, "teams", "t", "log.jsonl")), false);
    assert.equal(fs.existsSync(path.join(fakeRealHome, "logs", "t--l.jsonl")), false);

    process.env.VS_ALLOW_REAL_HOME = "1";
    appendHookLog("t", { agent: "plugin", lane: "l", type: "metric", text: "allowed hook log" });
    logDriftMetric({ id: "t", lanes: [{ id: "l", hub: true }] }, "allowed drift log", fakeRealHome);
    assert.equal(fs.existsSync(path.join(fakeRealHome, "teams", "t", "log.jsonl")), true);
    assert.equal(fs.existsSync(path.join(fakeRealHome, "logs", "t--l.jsonl")), true);
    const lines = fs.readFileSync(path.join(fakeRealHome, "teams", "t", "log.jsonl"), "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    assert.equal(warn.mock.callCount(), 1);
  } finally {
    if (prevReal === undefined) delete process.env.VS_TEST_REAL_HOME; else process.env.VS_TEST_REAL_HOME = prevReal;
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevAllow === undefined) delete process.env.VS_ALLOW_REAL_HOME; else process.env.VS_ALLOW_REAL_HOME = prevAllow;
    fs.rmSync(fakeRealHome, { recursive: true, force: true });
  }
});
