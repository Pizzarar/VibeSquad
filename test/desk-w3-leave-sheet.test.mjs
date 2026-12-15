import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { directionServer, team } from "./helpers/desk-direction.mjs";
import { lead, promise, seedLeave, seedLeavePromise } from "./helpers/desk-leave.mjs";
import { ownerHeaders } from "./helpers/local-owner.mjs";

test("owner leave digest reads remaining work, spend caps and direction", async t => {
  const retired = { ...lead, id: "rn-retired", labels: { ...lead.labels, role: "former-lead" } };
  const { base, home, file } = await directionServer(t, { backend: { listAgents: async () => [lead, retired] } });
  const direction = { priority: "push", autonomy: "build", polishStopped: true, hold: null };
  writeFileSync(file, JSON.stringify({ teams: [{ ...team, direction }, { id: "garden", lanes: [] }] }));
  seedLeave(home);

  const get = async path => {
    const response = await fetch(base + "/__vibesquad/leave" + path, { headers: ownerHeaders() });
    assert.equal(response.status, 200);
    return (await response.json()).projects;
  };
  assert.equal((await get("")).length, 2);
  const [studio] = await get("?project=studio");
  assert.deepEqual(studio.direction, { ...direction, releaseFreeze: null });
  const [design] = studio.lanes;
  assert.deepEqual(design.leads, [{ id: lead.id, name: lead.title }]);
  assert.equal(design.plans[0].title, "Studio lighting");
  assert.deepEqual(design.plans[0].blocks.map(({ id, nextGate }) => [id, nextGate]), [["B2", "UX"], ["B3", "Suite"]]);
  assert.equal(studio.spendCap, null);
  assert.equal(studio.spendLabel, "no cap tracked yet");

  seedLeavePromise(home);
  const [withPromise] = await get("?project=studio");
  const [proposal] = withPromise.lanes[0].proposals;
  assert.equal(proposal.authorizationState, "authorized");
  assert.deepEqual(proposal.promise, promise);
  assert.deepEqual(withPromise.spendCap[0].limit, promise.spendingLimit);

  mkdirSync(join(home, "studio-scheduler"));
  writeFileSync(join(home, "studio-scheduler", "state.json"), JSON.stringify({ projects: { studio: { spendCap: { maxUsd: 9 } } } }));
  const [withScheduler] = await get("?project=studio");
  assert.deepEqual(withScheduler.spendCap, { maxUsd: 9 });
  assert.equal(withScheduler.spendLabel, "9 USD");
});

test("leave digest rejects non-owner reads before calling the runner", async t => {
  const { base } = await directionServer(t, { backend: { listAgents: async () => assert.fail("runner called") } });
  const url = base + "/__vibesquad/leave?project=studio";
  assert.equal((await fetch(url)).status, 403);
  const headers = { "x-vs-agent-id": lead.id, "x-vs-agent-token": "fixture" };
  assert.equal((await fetch(url, { headers })).status, 403);
});
