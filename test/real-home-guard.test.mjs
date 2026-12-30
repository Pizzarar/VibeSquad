// Under a test runner nothing reads the developer's real ~/.vibesquad teams.json or talks to the real runner,
// even when a test forgot to set VIBESQUAD_HOME / VIBESQUAD_IGNORE_HOME_TEAMS.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isForbiddenRealHome, underTestRunner } from "../server/test-guard.mjs";
import { homeTeamsFilePath, resolveTeamsFilePath } from "../server/teams-file.mjs";
import { RunnerClient, readDiscovery, runnerHome } from "../server/backend/runner-client.mjs";
import { appendLog as appendHookLog } from "../server/hooks/agent-duties.ts";
import { logDriftMetric } from "../server/bug-lane-backfill.mjs";
import { appendVsLogEntry } from "../server/brainstorm.mjs";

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

test("shared log writers never write into the real home under the test runner unless VS_ALLOW_REAL_HOME=1", () => {
  const fakeRealHome = fs.mkdtempSync(path.join(os.tmpdir(), "vs-log-guard-"));
  const prevReal = process.env.VS_TEST_REAL_HOME;
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevAllow = process.env.VS_ALLOW_REAL_HOME;
  process.env.VS_TEST_REAL_HOME = fakeRealHome;
  process.env.VIBESQUAD_HOME = fakeRealHome;
  delete process.env.VS_ALLOW_REAL_HOME;
  try {
    appendHookLog("t", { agent: "plugin", lane: "l", type: "metric", text: "blocked hook log" });
    assert.equal(fs.existsSync(path.join(fakeRealHome, "teams", "t", "log.jsonl")), false);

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
  } finally {
    if (prevReal === undefined) delete process.env.VS_TEST_REAL_HOME; else process.env.VS_TEST_REAL_HOME = prevReal;
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevAllow === undefined) delete process.env.VS_ALLOW_REAL_HOME; else process.env.VS_ALLOW_REAL_HOME = prevAllow;
    fs.rmSync(fakeRealHome, { recursive: true, force: true });
  }
});
