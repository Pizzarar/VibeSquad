import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPartsParallelSummary,
  classifyPartParallelState,
  nextRovingIndex,
  partStateGlyph,
  partStateLabel,
} from "../src/promisePartsProgressLogic.ts";

function makePart(overrides = {}) {
  return {
    id: "part-a",
    title: "Part A",
    groupId: "g1",
    image: null,
    pieces: [
      { id: "p1", text: "One", done: true },
      { id: "p2", text: "Two", done: false },
    ],
    ready: false,
    working: [],
    ...overrides,
  };
}

test("classifyPartParallelState distinguishes active, waiting, completed, and unknown", () => {
  assert.equal(classifyPartParallelState(makePart({ working: [{ agentId: "a1", title: "W1" }] })), "active");
  assert.equal(classifyPartParallelState(makePart({ ready: true, working: [{ agentId: "a1", title: "W1" }] })), "active");
  assert.equal(classifyPartParallelState(makePart({ ready: false, working: [] })), "waiting");
  assert.equal(classifyPartParallelState(makePart({ ready: true, working: [] })), "completed");

  // When live worker feed is unavailable, incomplete parts are unknown (never mislabeled waiting),
  // while ready parts remain completed.
  assert.equal(classifyPartParallelState(makePart({ ready: false, working: [] }), { workingUnavailable: true }), "unknown");
  assert.equal(classifyPartParallelState(makePart({ ready: true, working: [] }), { workingUnavailable: true }), "completed");

  // Malformed data degrades to unknown safely.
  assert.equal(classifyPartParallelState(makePart({ working: null })), "unknown");
  assert.equal(classifyPartParallelState(makePart({ ready: true, working: null })), "completed");
  assert.equal(classifyPartParallelState(makePart({ pieces: null })), "unknown");
});

test("buildPartsParallelSummary counts parts only and never infers concurrency from worker counts", () => {
  const parts = [
    makePart({
      id: "done-1",
      title: "Done part",
      ready: true,
      pieces: [{ id: "p1", text: "All done", done: true }],
      working: [],
    }),
    makePart({
      id: "active-multi-worker",
      title: "Multi-worker part",
      ready: false,
      pieces: [
        { id: "p1", text: "Step 1", done: true },
        { id: "p2", text: "Step 2", done: false },
        { id: "p3", text: "Step 3", done: false },
      ],
      working: [
        { agentId: "w1", title: "Worker One" },
        { agentId: "w2", title: "Worker Two" },
        { agentId: "w3", title: "Worker Three" },
      ],
    }),
    makePart({
      id: "wait-1",
      title: "Waiting part",
      ready: false,
      pieces: [{ id: "p1", text: "Pending", done: false }],
      working: [],
    }),
    makePart({
      id: "wait-empty",
      title: "Empty part",
      ready: false,
      pieces: [],
      working: [],
    }),
  ];

  const summary = buildPartsParallelSummary(parts, { nowMs: Date.parse("2027-01-01T15:00:00Z") });
  assert.equal(summary.total, 4);
  // 3 workers on ONE part = 1 active part (NOT 3).
  assert.equal(summary.active, 1);
  assert.equal(summary.waiting, 2);
  assert.equal(summary.completed, 1);
  assert.equal(summary.unknown, 0);
  assert.equal(summary.active + summary.waiting + summary.completed + summary.unknown, summary.total);

  // Ordered active -> unknown -> waiting -> completed, preserving source order inside each bucket.
  assert.deepEqual(
    summary.items.map((item) => item.id),
    ["active-multi-worker", "wait-1", "wait-empty", "done-1"],
  );

  // Summary and item labels must not claim worker counts or concurrency numbers.
  assert.match(summary.summaryAccessibleLabel, /4 parts, 1 active, 2 waiting, 1 completed, 0 unknown/);
  assert.doesNotMatch(summary.summaryAccessibleLabel, /3 active|3 worker|3 parallel|concurren/i);
  const activeItem = summary.items[0];
  assert.equal(activeItem.progressLabel, "1/3");
  assert.doesNotMatch(activeItem.accessibleLabel, /3 worker|3 agent|3 parallel|concurren/i);
  assert.equal(summary.items[2].progressLabel, "No pieces");
});

test("buildPartsParallelSummary marks incomplete parts unknown when workingUnavailable is true", () => {
  const parts = [
    makePart({ id: "r1", title: "Ready", ready: true, pieces: [{ id: "p1", text: "Done", done: true }], working: [] }),
    makePart({ id: "o1", title: "Open 1", ready: false, working: [] }),
    makePart({ id: "o2", title: "Open 2", ready: false, working: [{ agentId: "stale", title: "Stale" }] }),
  ];

  const summary = buildPartsParallelSummary(parts, { workingUnavailable: true });
  assert.equal(summary.total, 3);
  assert.equal(summary.active, 0);
  assert.equal(summary.waiting, 0);
  assert.equal(summary.completed, 1);
  assert.equal(summary.unknown, 2);
  assert.equal(summary.workingUnavailable, true);
  assert.match(summary.summaryAccessibleLabel, /0 active, 0 waiting, 1 completed, 2 unknown, live work status unavailable/);
  assert.deepEqual(summary.items.map((item) => item.id), ["o1", "o2", "r1"]);
  assert.match(summary.items[0].accessibleLabel, /could not load who is working/);
  assert.match(summary.items[2].accessibleLabel, /live work status unavailable/);
});

test("state labels, glyphs, and empty input stay distinct and safe", () => {
  const states = ["active", "waiting", "completed", "unknown"];
  assert.equal(new Set(states.map(partStateLabel)).size, 4);
  assert.equal(new Set(states.map(partStateGlyph)).size, 4);

  const empty = buildPartsParallelSummary([]);
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.items, []);
  assert.match(empty.summaryAccessibleLabel, /0 parts/);
});

test("nextRovingIndex navigates with arrows, Home, End, and wraps cleanly", () => {
  assert.equal(nextRovingIndex(0, 4, "ArrowRight"), 1);
  assert.equal(nextRovingIndex(0, 4, "ArrowDown"), 1);
  assert.equal(nextRovingIndex(3, 4, "ArrowRight"), 0);
  assert.equal(nextRovingIndex(0, 4, "ArrowLeft"), 3);
  assert.equal(nextRovingIndex(0, 4, "ArrowUp"), 3);
  assert.equal(nextRovingIndex(2, 4, "Home"), 0);
  assert.equal(nextRovingIndex(1, 4, "End"), 3);
  assert.equal(nextRovingIndex(1, 4, "Enter"), null);
  assert.equal(nextRovingIndex(0, 0, "ArrowRight"), null);
  assert.equal(nextRovingIndex(-1, 3, "ArrowRight"), 1);
});
