import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLocalToken } from "../server/auth.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { commandScheduler, parseArgs } from "../cli/vs.mjs";
import { makeNo4180Fetch } from "./fixtures/no-4180-fetch.mjs";
import { applyToProposal, assertAuthorizedPromise, authorizeProposalBuild, readLaneProposals,
  setProposalPromise, upsertProposal } from "../server/proposals.mjs";
import { buildWorkerBrief, checkpointWork, createWork, getWork, holdHere, readSchedulerState } from "../server/studio-scheduler.mjs";
import { allocateSlots, checkStudioSpawnGate, setStudioCaps } from "../server/studio-allocator.mjs";

const owner = { kind: "owner", id: "owner" };
const teamId = "alpha", laneId = "art", proposalId = "menu";
const targetSha = "61af20ff";
const promise = { kind: "deliver", direction: "Ship", accountableLead: "lead", acceptanceScene: "Open",
  completionCondition: "Loads quickly", spendingLimit: { maxMinutes: 10 } };
const source = { sourceRef: "message:rn-1/123", text: "Use the compact menu", kind: "deliver" };
const binding = { proposalId, revision: 1, targetSha };
const correction = { ...source, ...binding, correction: true };
const storage = () => {
  const rootDir = mkdtempSync(join(tmpdir(), "onechat-b5-"));
  const releases = [];
  return { rootDir, homeDir: rootDir, appendLog() {}, releases, releaseWorkersFn: e => releases.push(e) };
};

async function active() {
  const opts = storage();
  const root = opts.rootDir;
  upsertProposal(teamId, laneId, { id: proposalId, title: "Menu", promise }, owner, root);
  authorizeProposalBuild(teamId, laneId, binding, owner, root);
  const work = await createWork({ project: teamId, lane: laneId, promiseRef: "proposal:menu", kind: "deliver" }, opts);
  const { workId } = work;
  const gate = () => checkStudioSpawnGate({ ...opts, role: "worker", team: teamId, lane: laneId, workId });
  const { slots } = await allocateSlots(opts);
  assert.equal(slots[0].authRevision, 1);
  assert.equal(slots[0].targetSha, targetSha);
  assert.equal(gate().allowed, true);
  return { opts, root, workId, gate };
}

async function serve(t, opts) {
  const api = createVibesquadMiddleware(opts.rootDir, { ...opts, backend: { listAgents: async () => [] } });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  const guardedFetch = makeNo4180Fetch(port);
  return {
    async post(path, data, status = 200) {
      const response = await guardedFetch("http://127.0.0.1:" + port + "/__vibesquad/proposals" + path, {
        method: "POST", headers: { "x-vibesquad-token": getLocalToken(), "content-type": "application/json" },
        body: JSON.stringify({ teamId, laneId, ...data }),
      });
      const body = await response.json();
      assert.equal(response.status, status, JSON.stringify(body));
      return body;
    },
    async cli(...args) {
      const flags = parseArgs(["scheduler", "work", ...args]);
      flags._.shift();
      let text = "";
      const env = { VIBESQUAD_HOME: process.env.VIBESQUAD_HOME, VIBESQUAD_PORT: port };
      await commandScheduler(flags, { env, fetch: guardedFetch }, s => { text += s; });
      return text;
    },
  };
}

test("Apply persists a revision and optional SHA, stale assent cannot write or authorize", () => {
  const root = storage().rootDir;
  const apply = input => applyToProposal(teamId, laneId, { ...source, ...input }, owner, root);
  const { proposal, receipt } = apply({ targetSha });
  assert.deepEqual(receipt, { proposalId: proposal.id, revision: 1, targetSha, sourceIndex: 0 });
  assert.equal(proposal.buildAuthorization, undefined);
  setProposalPromise(teamId, laneId, proposal.id, promise, owner, root);
  const assent = { proposalId: proposal.id, revision: 2, targetSha };
  const authorize = input => authorizeProposalBuild(teamId, laneId, input, owner, root);
  for (const action of [apply, authorize]) {
    assert.throws(() => action(receipt), { code: "PROPOSAL_REVISION_MISMATCH" });
    assert.throws(() => action({ ...assent, targetSha: "deadbeef" }), { code: "PROPOSAL_SHA_MISMATCH" });
    assert.throws(() => action({ ...assent, targetSha: "bad" }), { code: "PROPOSAL_INVALID" });
  }
  assert.equal(authorize(assent).proposal.buildAuthorization.targetSha, targetSha);
  assert.equal(apply(assent).proposal.revision, 2);
  assert.equal(assertAuthorizedPromise(teamId, laneId, proposal.id, root).authorized, true);
  assert.deepEqual(readLaneProposals(teamId, laneId, root).applies, [receipt, { ...assent, sourceIndex: 1 }]);
});

test("phone and desktop share Apply, correction drains the worker and reaches the next grant's brief", async t => {
  const { opts, root, workId, gate } = await active();
  const { post, cli } = await serve(t, opts);
  const read = file => readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
  assert.match(read("App.tsx"), /<ApplyToPromiseSheet[^]*if \(phoneShell\)[^]*<PhoneCockpit[^]*\{overlays\}/);
  assert.match(read("ApplyToPromiseSheet.tsx"), /targetSha: selectedSha,[^]*revision: existing.revision/);
  assert.match(read("ProposalsDocView.tsx"), /revision: proposal.revision, targetSha: proposal.targetSha/);
  await post("/apply", { ...correction, revision: 0 }, 409);
  await post("/apply", correction);
  await post("/apply", correction, 409);
  const w = readSchedulerState(opts).work[workId];
  assert.equal(w.state, "queued");
  assert.equal(w.authRevision, 1);
  assert.equal(w.staleAuthRevision, 1);
  assert.equal(w.corrections.length, 1);
  assert.deepEqual(w.corrections[0], { type: "correction", revision: 2, ts: w.corrections[0].ts, text: source.text });
  assert.match(await cli("show", workId), /stale[^]*correction rev 2 "Use the compact menu"/);
  assert.deepEqual(opts.releases.map(e => e.workId), [workId]);
  assert.equal(gate().allowed, false);
  assert.throws(() => buildWorkerBrief(workId, opts), { code: "PROMISE_STALE" });
  assert.equal((await allocateSlots(opts)).slots.length, 0);
  await post("/authorize", binding, 409);
  await post("/authorize", { ...binding, revision: 2 });
  assert.equal((await allocateSlots(opts)).slots[0].authRevision, 2);
  assert.equal(gate().allowed, true);
  assert.match(buildWorkerBrief(workId, opts), /rev 2 @ 61af20ff[^]*Use the compact menu/);
  assert.equal(readLaneProposals(teamId, laneId, root).proposals[0].sourceRefs.length, 1);
  assert.match(buildWorkerBrief(undefined, { ...opts, project: teamId, lane: laneId, promiseRef: "proposal:menu" }),
    /Use the compact menu/);
});

test("rapid correction and reauthorization cannot rebind an incumbent or bypass draining by checkpoint", async () => {
  const { opts, root, workId, gate } = await active();
  setProposalPromise(teamId, laneId, proposalId, { ...promise, direction: "Change keyboard navigation" }, owner, root);
  authorizeProposalBuild(teamId, laneId, { ...binding, revision: 2 }, owner, root);
  assert.equal(getWork(workId, opts).corrections[0].type, "correction");
  assert.equal(gate().code, "PROMISE_STALE");
  await assert.rejects(checkpointWork(workId, { authRevision: 2 }, opts), { status: 409 });
  assert.equal((await allocateSlots(opts)).slots.length, 0);
  assert.equal(opts.releases[0].workId, workId);
  assert.equal((await allocateSlots(opts)).slots[0].authRevision, 2);
  assert.match(buildWorkerBrief(workId, opts), /Change keyboard navigation/);
});

test("supersession stales and drains only matching work, never dispatches", async t => {
  const { opts, workId, gate } = await active();
  const { post } = await serve(t, opts);
  await setStudioCaps({ deliverSlots: 1 }, opts);
  const other = await createWork({ project: "beta", lane: laneId, kind: "deliver" }, opts);
  await post("", { action: "upsert-proposal", patch: { id: proposalId, status: "superseded" } });
  const w = readSchedulerState(opts).work[workId];
  assert.equal(w.state, "queued");
  assert.equal(w.staleAuthRevision, 1);
  assert.equal(w.supersession.type, "supersession");
  assert.equal(getWork(other.workId, opts).state, "queued");
  assert.deepEqual(opts.releases.map(e => e.workId), [workId]);
  assert.equal(gate().allowed, false);
  assert.throws(() => buildWorkerBrief(workId, opts), { code: "PROMISE_STALE" });
  assert.deepEqual((await allocateSlots(opts)).slots.map(w => w.workId), [other.workId]);
  await post("/authorize", { ...binding, revision: 2 }, 409);
});

test("publish checkpoints keep the original grant and SHA through a hold", async t => {
  const { opts, workId } = await active();
  const { cli } = await serve(t, opts);
  const update = (publishState, verificationSha) => checkpointWork(workId, { publishState, verificationSha }, opts);
  await assert.rejects(update("in-flight", "deadbeef"), { status: 409 });
  assert.match(await cli("checkpoint", workId, "--publish-state", "in-flight", "--verification-sha", targetSha), /publish in-flight @ 61af20ff/);
  await holdHere({ workId }, opts);
  await assert.rejects(update("published", "deadbeef"), { status: 409 });
  const w = await update("published", targetSha);
  assert.equal(w.publish.state, "published");
  assert.equal(w.publish.authRevision, 1);
  assert.equal(w.checkpoints[0].publish.state, "in-flight");
  assert.equal(w.state, "held");
  await assert.rejects(update("in-flight", targetSha), { status: 409 });
});

test("unmanaged work binds its incumbent revision and a correction does not enable slots", async t => {
  const opts = storage();
  const root = opts.rootDir;
  upsertProposal(teamId, laneId, { id: proposalId, title: "Menu", promise }, owner, root);
  applyToProposal(teamId, laneId, { ...source, ...binding }, owner, root);
  assert.throws(() => authorizeProposalBuild(teamId, laneId, { ...binding, targetSha: "1234567" }, owner, root),
    { code: "PROPOSAL_SHA_MISMATCH" });
  authorizeProposalBuild(teamId, laneId, binding, owner, root);
  const w = await createWork({ project: teamId, lane: laneId, promiseRef: "proposal:menu", kind: "deliver", state: "active" }, opts);
  assert.equal(w.authRevision, 1);
  const { post } = await serve(t, opts);
  await post("/apply", correction);
  assert.equal(readSchedulerState(opts).slots, undefined);
  assert.equal(getWork(w.workId, opts).state, "queued");
  assert.deepEqual(opts.releases.map(e => e.workId), [w.workId]);
});

test("a changed SHA stales the same revision before worker admission", async () => {
  const { opts, root, workId, gate } = await active();
  const doc = readLaneProposals(teamId, laneId, root);
  doc.proposals[0].targetSha = "deadbeef";
  writeFileSync(join(root, "docs", "lanes", laneId, "PROPOSALS.json"), JSON.stringify(doc));
  assert.equal(assertAuthorizedPromise(teamId, laneId, proposalId, root).reason, "authorization_stale");
  assert.equal(gate().code, "PROMISE_STALE");
  assert.throws(() => buildWorkerBrief(workId, opts), { code: "PROMISE_STALE" });
  assert.equal((await allocateSlots(opts)).slots.length, 0);
});

test("revision-only notes preserve authority and cannot silently add a target to an existing grant", () => {
  const root = storage().rootDir;
  const apply = patch => applyToProposal(teamId, laneId, { ...source, ...patch }, owner, root);
  const { proposal, receipt } = apply({});
  assert.deepEqual(receipt, { proposalId: proposal.id, sourceIndex: 0, revision: 1 });
  const assent = { proposalId: proposal.id, revision: 2 };
  setProposalPromise(teamId, laneId, proposal.id, promise, owner, root);
  assert.throws(() => buildWorkerBrief(undefined, { rootDir: root, project: teamId, lane: laneId,
    promiseRef: "proposal:" + proposal.id }), { code: "PROMISE_STALE" });
  authorizeProposalBuild(teamId, laneId, assent, owner, root);
  assert.equal(apply(assent).proposal.revision, 2);
  assert.throws(() => apply({ ...assent, targetSha }), { code: "PROPOSAL_SHA_MISMATCH" });
  assert.throws(() => apply({ proposalId: proposal.id, correction: true }), { code: "PROPOSAL_INVALID" });
  assert.equal(assertAuthorizedPromise(teamId, laneId, proposal.id, root).authorized, true);
});
