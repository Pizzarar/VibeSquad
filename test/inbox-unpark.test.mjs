// Audit F1: capped weekly unpark pass for old held inbox cards + due parkUntil sweep.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readInboxCards } from "../server/inbox.mjs";
import {
  UNPARK_MIN_AGE_MS,
  UNPARK_PER_LANE_CAP,
  UNPARK_TOTAL_CAP,
  runWeeklyUnparkPass,
  startInboxUnparkWatcher,
  unparkStatePath,
} from "../server/inbox-unpark.mjs";

const TMP_ROOT = path.join(os.homedir(), ".cache", "vs-test-tmp", "bug767");
const DAY_MS = 86_400_000;
// Monday 2026-12-21T14:05:00Z (ISO 2026-W52, just past WEEKLY_UNPARK_CRON 0 14 * * 1)
const MON_W52 = Date.parse("2026-12-21T14:05:00.000Z");
const MON_W53 = Date.parse("2026-12-28T14:05:00.000Z");

function mkHome(t) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const h = fs.mkdtempSync(path.join(TMP_ROOT, "unpark-"));
  t.after(() => fs.rmSync(h, { recursive: true, force: true }));
  return h;
}

function writeCards(home, cards) {
  fs.writeFileSync(path.join(home, "inbox.json"), JSON.stringify({ cards }, null, 2));
}

function heldCard(n, { teamId = "vibesquad", laneId = "bug-chaser", ageDays = 30, repeat = 0, extra = {} } = {}) {
  const parkedAt = new Date(MON_W52 - ageDays * DAY_MS).toISOString();
  return {
    id: `idea-${n}`,
    title: `Old bug ${n}`,
    text: `Old bug ${n}`,
    teamId,
    laneId,
    scope: "infra",
    status: "parked",
    parkedAt,
    summaryNote: repeat > 0 ? `re-seen by usage review x${repeat}, last 2026-12-10 (usage-review:opus)` : null,
    createdAt: parkedAt,
    updatedAt: parkedAt,
    ...extra,
  };
}

test("F1 weekly pass: single-lane backlog releases only perLaneCap, most repeated then oldest first", async (t) => {
  const home = mkHome(t);
  const cards = [];
  for (let i = 1; i <= 50; i++) {
    cards.push(heldCard(i, { ageDays: 15 + i })); // idea-50 is oldest (65d), idea-1 is youngest (16d)
  }
  // Make idea-5 most repeated (x4) and idea-12 second most repeated (x2)
  cards[4].summaryNote = "re-seen by usage review x4, last 2026-12-10 (usage-review:opus)";
  cards[11].summaryNote = "re-seen by usage review x2, last 2026-12-10 (usage-review:opus)";
  writeCards(home, cards);

  const metrics = [];
  const r1 = await runWeeklyUnparkPass({ home, nowMs: MON_W52, logMetric: (m) => metrics.push(m) });
  assert.equal(r1.releasedIds.length, UNPARK_PER_LANE_CAP);
  assert.deepEqual(r1.releasedIds, ["idea-5", "idea-12", "idea-50"]);
  assert.equal(metrics.length, 1, "emit one summary metric for the batch, never one per card");

  const after1 = readInboxCards(home);
  assert.equal(after1.filter((c) => !c.parkedAt).length, UNPARK_PER_LANE_CAP);
  assert.equal(after1.filter((c) => c.parkedAt).length, 50 - UNPARK_PER_LANE_CAP);
  for (const id of r1.releasedIds) {
    assert.match(after1.find((c) => c.id === id).text, /^Reopened 2026-12-21: weekly review of old held cards/m);
  }

  // Running the pass twice in the same week releases zero extra cards.
  const r2 = await runWeeklyUnparkPass({ home, nowMs: MON_W52 + 3_600_000, logMetric: (m) => metrics.push(m) });
  assert.equal(r2.alreadyRan, true);
  assert.deepEqual(r2.releasedIds, []);
  assert.equal(readInboxCards(home).filter((c) => !c.parkedAt).length, UNPARK_PER_LANE_CAP);

  // Next ISO week releases the next 3 oldest cards.
  const r3 = await runWeeklyUnparkPass({ home, nowMs: MON_W53, logMetric: (m) => metrics.push(m) });
  assert.equal(r3.releasedIds.length, UNPARK_PER_LANE_CAP);
  assert.deepEqual(r3.releasedIds, ["idea-49", "idea-48", "idea-47"]);
  assert.equal(readInboxCards(home).filter((c) => !c.parkedAt).length, UNPARK_PER_LANE_CAP * 2);
});

test("F1 weekly pass: 851-card backlog across 60 lanes releases only totalCap and survives restart & double run", async (t) => {
  const home = mkHome(t);
  const cards = [];
  for (let i = 1; i <= 851; i++) {
    const laneIdx = (i - 1) % 60;
    cards.push(heldCard(i, {
      teamId: `squad-${laneIdx % 6}`,
      laneId: `lane-${laneIdx}`,
      ageDays: 20 + (851 - i) % 40,
    }));
  }
  writeCards(home, cards);

  const metrics = [];
  // Simulated server boot #1
  const w1 = startInboxUnparkWatcher({
    home,
    now: () => MON_W52,
    tickMs: 60_000,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
    logMetric: (m) => metrics.push(m),
    env: {},
  });
  await w1.tick();
  w1.stop();

  const after1 = readInboxCards(home);
  const reopened1 = after1.filter((c) => !c.parkedAt);
  assert.equal(reopened1.length, UNPARK_TOTAL_CAP, "never release all 851 cards at once");
  assert.equal(metrics.length, 1, "single summary metric for the entire batch");
  // Check round-robin fairness: no lane exceeds UNPARK_PER_LANE_CAP (in fact 15 distinct lanes get 1 each)
  const perLane = new Map();
  for (const c of reopened1) {
    const k = `${c.teamId}/${c.laneId}`;
    perLane.set(k, (perLane.get(k) || 0) + 1);
  }
  assert.equal(perLane.size, UNPARK_TOTAL_CAP);
  for (const n of perLane.values()) assert.ok(n <= UNPARK_PER_LANE_CAP);
  assert.ok(fs.existsSync(unparkStatePath(home)), "state.json must be persisted for restart safety");

  // Second tick on same watcher instance releases 0 more.
  await w1.tick();
  assert.equal(readInboxCards(home).filter((c) => !c.parkedAt).length, UNPARK_TOTAL_CAP);

  // Simulated server restart: brand new watcher instance reading the same home directory 1 hour later.
  const w2 = startInboxUnparkWatcher({
    home,
    now: () => MON_W52 + 3_600_000,
    tickMs: 60_000,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
    logMetric: (m) => metrics.push(m),
    env: {},
  });
  await w2.tick();
  w2.stop();
  assert.equal(readInboxCards(home).filter((c) => !c.parkedAt).length, UNPARK_TOTAL_CAP);
  assert.equal(metrics.length, 1);

  // Next week after restart releases another capped batch (15 more, total 30).
  const w3 = startInboxUnparkWatcher({
    home,
    now: () => MON_W53,
    tickMs: 60_000,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
    logMetric: (m) => metrics.push(m),
    env: {},
  });
  await w3.tick();
  w3.stop();
  assert.equal(readInboxCards(home).filter((c) => !c.parkedAt).length, UNPARK_TOTAL_CAP * 2);
});

test("F1 weekly pass: skips young holds, future parkUntil, and closed cards; watcher still reopens due parkUntil mid-week", async (t) => {
  const home = mkHome(t);
  const youngDays = Math.floor(UNPARK_MIN_AGE_MS / DAY_MS) - 2;
  writeCards(home, [
    heldCard(1, { ageDays: youngDays }), // too young
    heldCard(2, { ageDays: 40, extra: { parkUntil: "2027-02-01", ownerPrinciple: true } }), // explicit future date
    heldCard(3, { ageDays: 40, extra: { status: "archived" } }),
    heldCard(4, { ageDays: 40, extra: { status: "rejected" } }),
    heldCard(5, { ageDays: 40, extra: { status: "handed-off" } }),
    heldCard(6, { ageDays: 30 }), // eligible!
    heldCard(7, { ageDays: 2, extra: { parkUntil: "2026-12-22", ownerPrinciple: true } }), // due Tuesday!
  ]);

  const w = startInboxUnparkWatcher({
    home,
    now: () => MON_W52,
    tickMs: 60_000,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
    env: {},
  });
  await w.tick();
  w.stop();
  let cards = readInboxCards(home);
  assert.deepEqual(
    cards.filter((c) => c.status === "parked" && !c.parkedAt).map((c) => c.id),
    ["idea-6"],
  );
  assert.ok(cards.find((c) => c.id === "idea-2").parkedAt, "future parkUntil respected");
  assert.ok(cards.find((c) => c.id === "idea-7").parkedAt, "Tuesday parkUntil not due on Monday");

  // Tuesday arrives (still ISO week W52!): weekly pass does NOT re-run, but due parkUntil DOES reopen!
  const wTue = startInboxUnparkWatcher({
    home,
    now: () => Date.parse("2026-12-22T01:00:00.000Z"),
    tickMs: 60_000,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
    env: {},
  });
  await wTue.tick();
  wTue.stop();
  cards = readInboxCards(home);
  assert.deepEqual(
    cards.filter((c) => c.status === "parked" && !c.parkedAt).map((c) => c.id),
    ["idea-6", "idea-7"],
  );
});

test("F1 weekly pass: deleted, damaged, or stale state.json after inbox write never releases a second batch in the same week", async (t) => {
  const home = mkHome(t);
  const cards = [];
  for (let i = 1; i <= 12; i++) {
    cards.push(heldCard(i, { ageDays: 20 + i }));
  }
  writeCards(home, cards);
  const stateFile = unparkStatePath(home);

  const metrics = [];
  const r1 = await runWeeklyUnparkPass({ home, nowMs: MON_W52, logMetric: (m) => metrics.push(m) });
  assert.equal(r1.releasedIds.length, UNPARK_PER_LANE_CAP);
  assert.equal(metrics.length, 1);
  for (const id of r1.releasedIds) {
    assert.equal(readInboxCards(home).find((c) => c.id === id).unparkedWeek, r1.weekKey);
  }

  // 1) Deleted state.json in the same week releases zero extra cards and restores state.json.
  fs.unlinkSync(stateFile);
  const rDeleted = await runWeeklyUnparkPass({ home, nowMs: MON_W52 + 3_600_000, logMetric: (m) => metrics.push(m) });
  assert.equal(rDeleted.alreadyRan, true);
  assert.deepEqual(rDeleted.releasedIds, []);
  assert.equal(readInboxCards(home).filter((c) => !c.parkedAt).length, UNPARK_PER_LANE_CAP);
  const restored = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(restored.weekKey, r1.weekKey);
  assert.deepEqual(restored.releasedIds.sort(), [...r1.releasedIds].sort());

  // 2) Damaged (unparseable) state.json in the same week releases zero extra cards and repairs state.json.
  fs.writeFileSync(stateFile, "{not valid json");
  const rDamaged = await runWeeklyUnparkPass({ home, nowMs: MON_W52 + 7_200_000, logMetric: (m) => metrics.push(m) });
  assert.equal(rDamaged.alreadyRan, true);
  assert.deepEqual(rDamaged.releasedIds, []);
  assert.equal(readInboxCards(home).filter((c) => !c.parkedAt).length, UNPARK_PER_LANE_CAP);
  assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).weekKey, r1.weekKey);

  // 3) Crash between inbox write and state.json write (stale prior week in state.json), even after a released
  //    card bounces and its "Reopened ... weekly review" line is replaced by another reopen reason.
  fs.writeFileSync(stateFile, JSON.stringify({ lastRunAt: MON_W52 - 7 * DAY_MS, weekKey: "2026-W51", releasedIds: [], releasedByLane: {} }));
  const modified = readInboxCards(home);
  const bounced = modified.find((c) => c.id === r1.releasedIds[0]);
  bounced.text = `${bounced.text.split("\n")[0]}\nReopened 2026-12-22: seen again by usage review (usage-review:opus).`;
  writeCards(home, modified);
  const rCrash = await runWeeklyUnparkPass({ home, nowMs: MON_W52 + 10_800_000, logMetric: (m) => metrics.push(m) });
  assert.equal(rCrash.alreadyRan, true);
  assert.deepEqual(rCrash.releasedIds, []);
  assert.equal(readInboxCards(home).filter((c) => !c.parkedAt).length, UNPARK_PER_LANE_CAP);
  assert.equal(metrics.length, 1, "no duplicate summary metric for skipped reruns");

  // 4) Next ISO week releases the next batch normally.
  const rNext = await runWeeklyUnparkPass({ home, nowMs: MON_W53, logMetric: (m) => metrics.push(m) });
  assert.equal(rNext.releasedIds.length, UNPARK_PER_LANE_CAP);
  assert.equal(readInboxCards(home).filter((c) => !c.parkedAt).length, UNPARK_PER_LANE_CAP * 2);
});

test("F1 weekly pass: failed inbox write does not mark the week done or skip the pass forever", async (t) => {
  const home = mkHome(t);
  const inboxFile = path.join(home, "inbox.json");
  const cards = [];
  for (let i = 1; i <= 5; i++) cards.push(heldCard(i, { ageDays: 20 + i }));
  writeCards(home, cards);
  const goodInbox = fs.readFileSync(inboxFile, "utf8");

  // Corrupt inbox.json so updateInboxCards throws before committing.
  fs.writeFileSync(inboxFile, "{broken");
  await assert.rejects(() => runWeeklyUnparkPass({ home, nowMs: MON_W52 }));
  assert.equal(fs.existsSync(unparkStatePath(home)), false, "state.json must not advance when inbox write failed");

  // Once inbox.json is healthy again, the same week's pass runs and releases its capped batch.
  fs.writeFileSync(inboxFile, goodInbox);
  const r = await runWeeklyUnparkPass({ home, nowMs: MON_W52 + 3_600_000 });
  assert.equal(r.releasedIds.length, UNPARK_PER_LANE_CAP);
  assert.equal(readInboxCards(home).filter((c) => !c.parkedAt).length, UNPARK_PER_LANE_CAP);
});
