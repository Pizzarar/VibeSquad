import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWork, retireWork, holdHere } from "../server/studio-scheduler.mjs";
import { allocateSlots, checkStudioSpawnGate } from "../server/studio-allocator.mjs";
import { assertStudioSpawn } from "../server/spawn-route.mjs";
import { authorizeProposalBuild, upsertProposal } from "../server/proposals.mjs";
import { isSchedulerReadAction } from "../cli/vs.mjs";

const team = "vibesquad";
const lane = "studio-scheduler";
const owner = { kind: "owner", id: "owner" };
const promise = {
  kind: "deliver",
  direction: "Ship studio slot diagnostics",
  accountableLead: lane,
  acceptanceScene: "preview",
  completionCondition: "Slot holders are reported and closed rows never block",
  spendingLimit: { maxUsd: 10 },
};

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "vs-slots-2873-"));
  const homeDir = join(dir, "home");
  const rootDir = join(dir, "root");
  const baseDir = join(dir, "base");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(baseDir, { recursive: true });
  writeFileSync(join(homeDir, "teams.json"), JSON.stringify({
    teams: [{ id: team, lanes: [{ id: lane }, { id: "other-lane" }] }],
  }));
  return { homeDir, rootDir, baseDir };
}

test("idea-2873/2977: finished or parked work row does not block authorized proposal spawn", async () => {
  const opts = setup();
  await upsertProposal(team, lane, { title: "W2", id: "prop-6cfa3bc0", promise }, owner, opts.rootDir, opts.baseDir);
  await authorizeProposalBuild(team, lane, { proposalId: "prop-6cfa3bc0", revision: 1 }, owner, opts.rootDir, opts.baseDir);

  // Create a work row and retire it as parked (like a failed/superseded wave unit).
  const oldParked = await createWork({
    project: team,
    lane,
    kind: "deliver",
    promiseRef: "proposal:prop-6cfa3bc0",
    nextAction: "Old parked W2 work",
  }, opts);
  await retireWork(oldParked.workId, { outcome: "parked", reason: "PROMISE_UNAUTHORIZED" }, opts);

  const gateParked = checkStudioSpawnGate({
    ...opts,
    team,
    lane,
    role: "worker",
    profile: "Implement",
    promiseRef: "proposal:prop-6cfa3bc0",
  });
  assert.equal(gateParked.allowed, true, `expected parked row not to block spawn, got ${JSON.stringify(gateParked)}`);

  // Create another work row and retire it as merged (state: done).
  const oldDone = await createWork({
    project: team,
    lane,
    kind: "deliver",
    promiseRef: "proposal:prop-6cfa3bc0",
    nextAction: "Old merged W2 work",
  }, opts);
  await retireWork(oldDone.workId, { outcome: "merged", verificationSha: "a".repeat(40) }, opts);

  const gateDone = checkStudioSpawnGate({
    ...opts,
    team,
    lane,
    role: "worker",
    profile: "Implement",
    promiseRef: "proposal:prop-6cfa3bc0",
  });
  assert.equal(gateDone.allowed, true, `expected done row not to block spawn, got ${JSON.stringify(gateDone)}`);
});

test("idea-2873/2977: NO_STUDIO_SLOT refusal names the holder (workId, title, state) and what frees it", async () => {
  const opts = setup();
  await upsertProposal(team, lane, { title: "W2", id: "prop-eefa320d", promise }, owner, opts.rootDir, opts.baseDir);
  await authorizeProposalBuild(team, lane, { proposalId: "prop-eefa320d", revision: 1 }, owner, opts.rootDir, opts.baseDir);

  // Active Deliver work in another lane holds the project's single Deliver slot.
  const holder = await createWork({
    project: team,
    lane: "other-lane",
    kind: "deliver",
    nextAction: "Hold project deliver slot",
    state: "active",
  }, opts);

  const gate = checkStudioSpawnGate({
    ...opts,
    team,
    lane,
    role: "worker",
    profile: "Implement",
    promiseRef: "proposal:prop-eefa320d",
  });
  assert.equal(gate.allowed, false);
  assert.equal(gate.code, "NO_STUDIO_SLOT");
  assert.ok(Array.isArray(gate.holders) && gate.holders.length >= 1, "expected holders array");
  assert.equal(gate.holders[0].workId, holder.workId);
  assert.equal(gate.holders[0].title, "Hold project deliver slot");
  assert.equal(gate.holders[0].state, "active");
  assert.match(String(gate.detail ?? ""), new RegExp(holder.workId));
  assert.match(String(gate.detail ?? ""), /Hold project deliver slot/);
  assert.match(String(gate.detail ?? ""), /active/);
  assert.match(String(gate.hint ?? ""), /vs scheduler/);

  // assertStudioSpawn surfaces the holder and fix hint in the thrown error message.
  assert.throws(
    () => assertStudioSpawn({
      ...opts,
      team,
      lane,
      role: "worker",
      profile: "Implement",
      promiseRef: "proposal:prop-eefa320d",
    }),
    (err) => err?.code === "NO_STUDIO_SLOT" &&
      err.message.includes(holder.workId) &&
      err.message.includes("Hold project deliver slot") &&
      err.message.includes("active") &&
      Array.isArray(err.holders) && err.holders[0]?.workId === holder.workId,
  );

  // Held work on the target lane also reports its own workId, title, state and how to free it.
  const heldWork = await createWork({
    project: team,
    lane,
    kind: "deliver",
    promiseRef: "proposal:prop-eefa320d",
    nextAction: "Paused studio work",
  }, opts);
  await holdHere({ workId: heldWork.workId }, opts);
  await allocateSlots(opts);

  const gateHeld = checkStudioSpawnGate({
    ...opts,
    team,
    lane,
    role: "worker",
    profile: "Implement",
    promiseRef: "proposal:prop-eefa320d",
  });
  assert.equal(gateHeld.allowed, false);
  assert.equal(gateHeld.code, "NO_STUDIO_SLOT");
  assert.ok(gateHeld.holders?.some(h => h.workId === heldWork.workId && h.state === "held"));
  assert.match(String(gateHeld.detail ?? ""), new RegExp(heldWork.workId));
  assert.match(String(gateHeld.hint ?? ""), /unhold|close/);
});

test("idea-2873/2977: leads can read scheduler slots without an owner verb, writes stay owner-only", () => {
  assert.equal(isSchedulerReadAction({ _: ["slots"] }), true);
  assert.equal(isSchedulerReadAction({ _: ["status"] }), true);
  assert.equal(isSchedulerReadAction({ _: ["work", "list"] }), true);
  assert.equal(isSchedulerReadAction({ _: ["work", "show", "wrk_abc123_def456"] }), true);
  // Writes remain owner-only.
  assert.equal(isSchedulerReadAction({ _: ["allocate"] }), false);
  assert.equal(isSchedulerReadAction({ _: ["hold", "vibesquad"] }), false);
  assert.equal(isSchedulerReadAction({ _: ["work", "close", "wrk_abc123_def456"] }), false);
});
