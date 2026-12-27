import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { laneArtifactDir } from "../server/lane-spec.mjs";
import { readLeaveDigest } from "../server/leave-digest.mjs";
import { recordWorkSpend, setStudioCaps } from "../server/studio-allocator.mjs";
import { createWork } from "../server/studio-scheduler.mjs";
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
  assert.equal(proposal.running, false);
  assert.equal(proposal.held, false);
  assert.deepEqual(withPromise.spendCap[0].limit, promise.spendingLimit);

  mkdirSync(join(home, "studio-scheduler"));
  writeFileSync(join(home, "studio-scheduler", "state.json"), JSON.stringify({
    projects: { studio: { spendCap: { maxUsd: 9 } } },
    work: {
      running: { project: "Studio", lane: "Design", promiseRef: "proposal:lighting", state: "active" },
      otherLane: { project: "studio", lane: "sound", promiseRef: "proposal:lighting", state: "held" },
      otherProject: { project: "garden", lane: "design", promiseRef: "proposal:lighting", state: "held" },
      otherPromise: { project: "studio", lane: "design", promiseRef: "proposal:preview", state: "held" },
    },
  }));
  const [withScheduler] = await get("?project=studio");
  assert.deepEqual(withScheduler.spendCap, { maxUsd: 9 });
  assert.equal(withScheduler.spendLabel, "9 USD");
  assert.equal(withScheduler.lanes[0].proposals[0].running, true);
  assert.equal(withScheduler.lanes[0].proposals[0].held, false);
});

test("leave digest shows project spend with live caps, promises or no cap", async t => {
  const { base, home, file } = await directionServer(t, { backend: { listAgents: async () => [lead] } });
  writeFileSync(file, JSON.stringify({ teams: [team, { ...team, id: "garden" }] }));
  const opts = { homeDir: home };
  const item = await createWork({ project: "studio", lane: "design", kind: "deliver" }, opts);
  await recordWorkSpend(item.workId, { usd: 12.5, tokens: 1350 }, opts);
  const get = async () => {
    const response = await fetch(base + "/__vibesquad/leave?project=Studio", { headers: ownerHeaders() });
    assert.equal(response.status, 200);
    return (await response.json()).projects[0];
  };
  const withoutCap = await get();
  assert.equal(withoutCap.spendLabel, "no cap tracked yet");
  assert.equal(withoutCap.recordedSpendLabel, "Spent $12.50 · 1,350 tokens");
  seedLeavePromise(home);
  assert.deepEqual((await get()).spendCap[0].limit, promise.spendingLimit);

  const garden = await createWork({ project: "garden", lane: "design", kind: "deliver" }, opts);
  await recordWorkSpend(garden.workId, { usd: 7.5 }, opts);
  await setStudioCaps({ spendCapUsd: 100 }, opts);
  const shared = await get();
  assert.deepEqual(shared.spendCap, { maxUsd: 100 });
  assert.equal(shared.spendLabel, "Studio cap $100.00");
  assert.equal(shared.recordedSpendLabel, "Project spent $12.50 · 1,350 tokens");

  await setStudioCaps({ projectSpendCapUsd: 75 }, opts);
  assert.deepEqual((await get()).spendCap, { maxUsd: 75 });

  await setStudioCaps({ project: "Studio", spendingLimit: { maxUsd: 50, maxTokens: 2000 } }, opts);
  const project = await get();
  assert.deepEqual(project.spendCap, { maxUsd: 50, maxTokens: 2000 });
  assert.deepEqual(project.spend, { usd: 12.5, tokens: 1350, minutes: 0, units: 0 });
  assert.equal(project.spendLabel, "Cap $50.00 · 2,000 tokens");
  const filtered = await fetch(base + "/__vibesquad/leave?project=studio", { headers: ownerHeaders() });
  assert.equal((await filtered.json()).studioBudget, "Studio spent $20.00 · 1,350 tokens · Studio cap $100.00");
});

test("leave digest rejects non-owner reads before calling the runner", async t => {
  const { base } = await directionServer(t, { backend: { listAgents: async () => assert.fail("runner called") } });
  const url = base + "/__vibesquad/leave?project=studio";
  assert.equal((await fetch(url)).status, 403);
  const headers = { "x-vs-agent-id": lead.id, "x-vs-agent-token": "fixture" };
  assert.equal((await fetch(url, { headers })).status, 403);
});

test("leave digest tracks environment caps without a saved cap", async t => {
  const { home } = await directionServer(t);
  const options = { rootDir: home, homeDir: home, backend: { listAgents: async () => [] } };
  for (const [env, maxUsd, label] of [
    [{ VS_STUDIO_SPEND_CAP_USD: "100" }, 100, "Studio cap $100.00"],
    [{ VS_STUDIO_SPEND_CAP_USD: "100", VS_STUDIO_PROJECT_SPEND_CAP_USD: "0" }, 0, "Cap $0.00"],
  ]) {
    const { projects: [studio] } = await readLeaveDigest({ ...options, env });
    assert.equal(studio.budgetTracked, true);
    assert.deepEqual(studio.spendCap, { maxUsd });
    assert.equal(studio.spendLabel, label);
  }
});

test("idea-2603: an old authorized proposal with no terms is not listed as Authorized", async t => {
  const { base, home, file } = await directionServer(t, { backend: { listAgents: async () => [lead] } });
  writeFileSync(file, JSON.stringify({ teams: [team] }));
  seedLeave(home);
  seedLeavePromise(home);
  const get = async () => (await (await fetch(base + "/__vibesquad/leave?project=studio", { headers: ownerHeaders() })).json()).projects[0].lanes[0].proposals;
  assert.equal((await get()).length, 1, "control: a proposal with terms is listed");
  const store = join(laneArtifactDir("studio", "design", undefined, home), "PROPOSALS.json");
  const doc = JSON.parse(readFileSync(store, "utf8"));
  for (const proposal of doc.proposals) delete proposal.promise;
  writeFileSync(store, JSON.stringify(doc));
  assert.deepEqual(await get(), [], "no terms, not Authorized");
});
