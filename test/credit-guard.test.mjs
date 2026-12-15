import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFileLock } from "../server/file-lock.mjs";
import { createWork, getWork } from "../server/studio-scheduler.mjs";
import { checkStudioSpawnGate, setStudioCaps, studioSlots, recordWorkSpend } from "../server/studio-allocator.mjs";
import { buildWeeklyDigest } from "../server/usage-weekly.mjs";

test("project and studio budget stops drain all affected experiments without holding state lock", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "studio-budget-"));
  const released = [];
  const opts = { homeDir, appendLog() {}, async releaseWorkersFn(job) {
    await withFileLock(join(homeDir, "studio-scheduler", "state.json"), () => {}, { timeoutMs: 1000 });
    released.push(job.workId);
  } };
  await setStudioCaps({ projectSpendCapUsd: 5, spendCapUsd: 7 }, opts);
  const add = project => createWork({ project, lane: "art", kind: "explore" }, opts);
  const a = await add("a"), b = await add("A"), c = await add("c");
  const delta = { units: 1, tokens: 20, usd: 5, minutes: 3 };
  await recordWorkSpend(a.workId, delta, opts);
  assert.deepEqual(released, [a.workId, b.workId]);
  assert.equal(getWork(b.workId, opts).exploreOutcome.stopReason, "spend-cap");
  assert.deepEqual(studioSlots(opts).projects.a.spend, delta);
  assert.deepEqual(studioSlots(opts).spend, delta);
  assert.equal(checkStudioSpawnGate({ ...opts, team: "A", lane: "other" }).code, "SPEND_CAP");
  assert.equal(getWork(c.workId, opts).state, "active");
  await recordWorkSpend(c.workId, { usd: 2 }, opts);
  assert.equal(released[2], c.workId);
  assert.equal(checkStudioSpawnGate({ ...opts, team: "new" }).code, "SPEND_CAP");
  const digest = buildWeeklyDigest({ home: homeDir, ledger: [], cards: [], rows: () => [] });
  assert.match(digest.md, /Studio total to date .*1 units, 20 tokens, \$7, 3 minutes/);
  assert.equal(digest.weeks.every(w => w.units === 0), true);
});
