import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as scheduler from "../server/studio-scheduler.mjs";
import { removeWave } from "../server/wave-loop.mjs";
import { waveFixture, WAVE_PROJECT } from "../scripts/wave-loop-scenario.mjs";
import { buildTimelineBoard, workWaitsOnOwner } from "../src/timelineBoardLogic.ts";
import { buildFeatureTimeline } from "../src/featureTimelineLogic.ts";

const team = "vibesquad";
const lane = "feature-wave";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "vs-close-3480-"));
  const homeDir = join(dir, "home");
  const rootDir = join(dir, "root");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(rootDir, { recursive: true });
  writeFileSync(join(homeDir, "teams.json"), JSON.stringify({
    teams: [{ id: team, lanes: [{ id: lane, controller: "one-chat" }, { id: "desk" }] }],
  }));
  return { homeDir, rootDir, appendLog() {} };
}

test("idea-3480: closeWork retires a parked/needs-owner work row as superseded, is idempotent, and survives restart", async () => {
  assert.equal(typeof scheduler.closeWork, "function", "expected closeWork export from studio-scheduler.mjs");
  const opts = setup();

  const w = await scheduler.createWork({
    project: team,
    lane,
    kind: "deliver",
    nextAction: "Superseded wave unit feature-timeline",
  }, opts);
  await scheduler.retireWork(w.workId, { outcome: "needs-owner", reason: "PROMISE_UNAUTHORIZED" }, opts);

  const closed = await scheduler.closeWork(w.workId, { reason: "superseded" }, { ...opts, manageSlots: true });
  assert.equal(closed.state, "done");
  assert.equal(closed.retired?.outcome, "retired");
  assert.equal(closed.retired?.reason, "superseded");
  assert.equal(closed.superseded, true);
  assert.ok(closed.closedAt);

  // Closing twice is harmless (idempotent, no extra checkpoint).
  const cpCount = closed.checkpoints.length;
  const closedAgain = await scheduler.closeWork(w.workId, { reason: "superseded" }, { ...opts, manageSlots: true });
  assert.equal(closedAgain.state, "done");
  assert.equal(closedAgain.checkpoints.length, cpCount);

  // Persisted to disk (survives restart).
  const fresh = scheduler.getWork(w.workId, opts);
  assert.equal(fresh.state, "done");
  assert.equal(fresh.retired?.outcome, "retired");
  assert.equal(fresh.retired?.reason, "superseded");

  // Timeline does not count the retired row as needs-owner or blocked.
  assert.equal(workWaitsOnOwner(fresh), false);
  const status = scheduler.schedulerStatus({ ...opts, project: team });
  const views = [{ team: { id: team, name: team, lanes: [{ id: lane, name: lane }] }, lanes: [] }];
  const board = buildTimelineBoard({ status, projectId: team, pending: [], views });
  assert.equal(board.lanes.every(l => l.blocked.every(i => i.workId !== w.workId)), true);
  const timeline = buildFeatureTimeline({
    status,
    projectId: team,
    pending: [],
    views,
  });
  assert.equal(timeline.counts.needsYou, 0);
  assert.equal(timeline.shown.some(r => r.state === "needs-owner"), false);
});

test("idea-3480: closeWork refuses a work row with a running agent", async () => {
  assert.equal(typeof scheduler.closeWork, "function", "expected closeWork export from studio-scheduler.mjs");
  const opts = setup();

  const w = await scheduler.createWork({
    project: team,
    lane: "desk",
    kind: "deliver",
    nextAction: "Active work with running worker",
    state: "active",
  }, opts);

  const runningBackend = {
    async listAgents() {
      return [{
        id: "rn-live-worker-1",
        status: "running",
        archivedAt: null,
        labels: { team, lane: "desk", role: "worker", "vs.work-id": w.workId },
      }];
    },
  };

  await assert.rejects(
    () => scheduler.closeWork(w.workId, { reason: "superseded" }, { ...opts, backend: runningBackend }),
    (err) => err?.code === "WORK_RUNNING" && err?.status === 409,
  );
  // Row must remain untouched (not retired).
  const stillActive = scheduler.getWork(w.workId, opts);
  assert.equal(stillActive.state, "active");
  assert.equal(stillActive.retired, undefined);

  // Once the agent is idle/done, closing succeeds.
  const idleBackend = {
    async listAgents() {
      return [{
        id: "rn-live-worker-1",
        status: "idle",
        archivedAt: null,
        labels: { team, lane: "desk", role: "worker", "vs.work-id": w.workId },
      }];
    },
  };
  const closed = await scheduler.closeWork(w.workId, { reason: "superseded" }, { ...opts, backend: idleBackend });
  assert.equal(closed.state, "done");
  assert.equal(closed.retired?.outcome, "retired");
});

test("idea-3480: removeWave retires the live work rows of its wave and survives restart", async (t) => {
  const f = await waveFixture(t);
  await f.create();
  // Create a live parked/needs-owner work row attached to u1 of this wave.
  const wave = f.wave();
  const w = await scheduler.createWork({
    project: WAVE_PROJECT,
    lane: wave.lane,
    kind: "deliver",
    waveRef: `wave:${wave.wave}/${wave.units[0].id}`,
    nextAction: "Superseded wave unit",
  }, f.opts);
  await scheduler.retireWork(w.workId, { outcome: "needs-owner", reason: "PROMISE_UNAUTHORIZED" }, f.opts);

  const runningBackend = {
    async listAgents() {
      return [{ id: "rn-wave-1", status: "running", archivedAt: null, labels: { "vs.work-id": w.workId } }];
    },
  };
  await assert.rejects(
    () => removeWave(WAVE_PROJECT, { ...f.opts, backend: runningBackend }),
    (err) => err?.code === "WORK_RUNNING" && err?.status === 409,
  );
  // Wave and work row remain intact when refused.
  assert.ok(f.wave());
  assert.equal(scheduler.getWork(w.workId, f.opts).state, "parked");

  const out = await removeWave(WAVE_PROJECT, f.opts);
  assert.equal(out.ok, true);
  assert.ok(Array.isArray(out.retiredWorkIds) && out.retiredWorkIds.includes(w.workId));

  // Work row is now retired/done on disk (survives restart).
  const after = scheduler.getWork(w.workId, f.opts);
  assert.equal(after.state, "done");
  assert.equal(after.retired?.outcome, "retired");
  assert.equal(after.retired?.reason, "wave-removed");
});
