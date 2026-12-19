import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readTeamsConfig } from "../server/teams-file.mjs";
import { directionServer, endpoint, team } from "./helpers/desk-direction.mjs";
import { ownerHeaders } from "./helpers/local-owner.mjs";

const routes = ["/api/teams", "/__vibesquad/teams", endpoint];
const releaseFreeze = { commit: "a1b2c3d", at: "2026-12-12T12:00:00.000Z", release: "0.4.1", items: ["idea-12", "plan:one", "decision:34"] };
const direction = { polishStopped: true, releaseFreeze };

function put(base, path, value, headers = ownerHeaders()) {
  const body = path === endpoint ? value : { teams: [{ ...team, direction: value }] };
  return fetch(base + path, { method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
}

test("Direction round-trips on each PUT, trims the release and supports unfreezing", async t => {
  const { base, home, file } = await directionServer(t);
  for (const path of routes) {
    const res = await put(base, path, { ...direction, releaseFreeze: { ...releaseFreeze, release: " 0.4.1 " } });
    assert.equal(res.status, 200, await res.text());
    assert.deepEqual(readTeamsConfig(home).teams[0].direction, direction);
    assert.deepEqual((await (await fetch(base + "/api/teams")).json()).teams[0].direction, direction);
    assert.equal((await put(base, endpoint, { polishStopped: true })).status, 200);
    assert.deepEqual(readTeamsConfig(home).teams[0].direction, { polishStopped: true });
  }
  assert.equal(JSON.parse(readFileSync(file)).marker, "preserved");
  const minimal = { releaseFreeze: { commit: "abc", at: releaseFreeze.at } };
  assert.equal((await put(base, endpoint, minimal)).status, 200);
  assert.deepEqual(readTeamsConfig(home).teams[0].direction, minimal);
});

test("Direction writes require an owner on every route", async t => {
  const { base, file } = await directionServer(t);
  const before = readFileSync(file, "utf8");
  const agent = { "x-vs-agent-id": "rn-test", "x-vs-agent-token": "verified" };
  for (const headers of [{}, agent, ownerHeaders(agent)]) {
    for (const path of routes) assert.equal((await put(base, path, direction, headers)).status, 403, path);
  }
  assert.equal(readFileSync(file, "utf8"), before);
});

test("Direction rejects extra keys, wrong types, blank fields and invalid timestamps before writing", async t => {
  const { base, file } = await directionServer(t);
  const before = readFileSync(file, "utf8");
  const invalid = [
    null, [], "stop", { extra: true }, { polishStopped: 1 }, { polishStopped: null },
    { releaseFreeze: null }, { releaseFreeze: [] }, { releaseFreeze: {} },
    ...[{ unknown: true }, { commit: 7 }, { commit: " " }, { at: 0 }, { at: "123" },
      { at: "2026-02-30T00:00:00Z" }, { items: "idea-1" }, { items: ["ok", 1] },
      { release: 1 }, { release: "" }, { release: "  " }].map(patch => ({ releaseFreeze: { ...releaseFreeze, ...patch } })),
  ];
  for (const path of routes) {
    for (const value of invalid) assert.equal((await put(base, path, value)).status, 400, path + JSON.stringify(value));
  }
  assert.equal(readFileSync(file, "utf8"), before);
});

test("Direction PUT cannot overwrite a newer revision or create a missing team", async t => {
  const { base } = await directionServer(t);
  assert.equal((await put(base, endpoint, direction, ownerHeaders({ "if-match": "0".repeat(40) }))).status, 409);
  assert.equal((await fetch(base + endpoint.replace("studio", "missing"), {
    method: "PUT", headers: ownerHeaders(), body: JSON.stringify(direction),
  })).status, 404);
});
