import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { directionOf, readTeamsConfig, releaseFreezeOf } from "../server/teams-file.mjs";
import { directionServer, endpoint, team } from "./helpers/desk-direction.mjs";
import { ownerHeaders } from "./helpers/local-owner.mjs";

const hold = { at: "2026-12-12T12:00:00.000Z", by: "owner" };
const releaseFreeze = { commit: "a1b2c3d", at: hold.at };
const settings = { polishStopped: true, releaseFreeze, priority: "push", autonomy: "build", hold };
const routes = [
  ["PUT", endpoint, direction => direction],
  ["PATCH", "/api/teams", direction => ({ op: "setDirection", teamId: team.id, direction })],
  ...["/api/teams", "/__vibesquad/teams"].map(path => ["PUT", path, direction => ({ teams: [{ ...team, direction }] })]),
];

function write(base, [method, path, body], value, headers = ownerHeaders()) {
  return fetch(base + path, {
    method, headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body(value)),
  });
}

test("Direction reads leave missing choices unset and preserve release scope across hold and release", async t => {
  const { base, home } = await directionServer(t);
  const current = () => readTeamsConfig(home).teams[0];
  assert.deepEqual(directionOf(current()), {
    polishStopped: false, releaseFreeze: null, priority: null, autonomy: null, hold: null,
  });
  for (const route of routes) {
    for (const direction of [
      settings, { ...settings, priority: "maintain", autonomy: "health" },
      { ...settings, priority: "park", autonomy: "leave" }, { ...settings, hold: null, autonomy: "explore" },
    ]) {
      const res = await write(base, route, direction);
      assert.equal(res.status, 200, await res.text());
      const saved = current();
      assert.deepEqual(saved.direction, direction);
      assert.deepEqual(directionOf(saved), direction);
      assert.deepEqual(releaseFreezeOf(saved), releaseFreeze);
    }
  }
});

test("Non-owners cannot set scheduling choices or hold a project", async t => {
  const { base, file } = await directionServer(t);
  const before = readFileSync(file, "utf8");
  const agent = { "x-vs-agent-id": "rn-test", "x-vs-agent-token": "verified" };
  for (const route of routes) {
    for (const headers of [{}, agent, ownerHeaders(agent)]) {
      assert.equal((await write(base, route, settings, headers)).status, 403);
    }
  }
  assert.equal(readFileSync(file, "utf8"), before);
});

test("Unknown keys, invalid scheduling choices and malformed holds fail before writing", async t => {
  const { base, file } = await directionServer(t);
  const before = readFileSync(file, "utf8");
  const invalid = [
    { unexpected: true }, { priority: "Push" }, { priority: null }, { priority: ["push"] },
    { autonomy: "push" }, { autonomy: false }, { autonomy: null },
    ...[false, "held", [], {}, { at: hold.at }, { by: "owner" }, { ...hold, by: " " },
      { ...hold, at: "" }, { ...hold, at: 1 }, { ...hold, by: [] }, { ...hold, extra: true }].map(hold => ({ hold })),
  ];
  for (const route of routes) {
    for (const patch of invalid) {
      const res = await write(base, route, { ...settings, ...patch });
      assert.equal(res.status, 400, route[1] + JSON.stringify(patch));
    }
  }
  assert.equal(readFileSync(file, "utf8"), before);
});

test("Opening and selecting projects contain zero teams writes", () => {
  // Guard both callbacks. The browser test counts actual network writes including effects.
  for (const [file, name] of [["BoringAde.tsx", "openProject"], ["App.tsx", "onTeam"]]) {
    const source = readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
    const start = source.indexOf("  const " + name + " = ");
    assert.ok(start >= 0, name);
    const callback = source.slice(start, source.indexOf("\n  const ", start + 1));
    assert.match(callback, /onSelectSquad\(id\)|setTeamId\(id\)/);
    assert.equal([...callback.matchAll(/\b(?:saveTeamDirection|saveTeams|priority|fetch)\b/g)].length, 0, name);
  }
});
