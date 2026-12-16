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
