import assert from "node:assert/strict";
import test from "node:test";
import { buildContextChips, usesContextChips, CHIPS_MAX_CHARS } from "../server/context-chips.mjs";

const teams = { teams: [{ id: "vibesquad", lanes: [{ id: "mod", controller: "one-chat" }, { id: "other" }, { id: "explicit", controller: "classic" }] }] };

test("only a one-chat lane uses chips; classic, unset and unknown lanes never do", () => {
  assert.equal(usesContextChips("vibesquad", "mod", teams), true);
  for (const l of ["other", "explicit", "nope"]) assert.equal(usesContextChips("vibesquad", l, teams), false);
  assert.equal(usesContextChips("nope", "mod", teams), false);
});

test("chips are deterministic regardless of input order", () => {
  const log = [{ ts: "2026-12-17T02:00:00Z", type: "decision", text: "b" }, { ts: "2026-12-17T01:00:00Z", type: "you", text: "a" }];
  const work = [{ workId: "w2" }, { workId: "w1", promiseRef: "p" }];
  const a = buildContextChips({ laneId: "mod", work, logEntries: log });
  const b = buildContextChips({ laneId: "mod", work: [...work].reverse(), logEntries: [...log].reverse() });
  assert.equal(a, b);
  assert.ok(a.indexOf("w1") < a.indexOf("w2"));
});

test("chips are hard-capped and keep the newest log lines", () => {
  const logEntries = Array.from({ length: 500 }, (_, i) => ({ ts: `2026-12-17T00:${String(i % 60).padStart(2, "0")}:00Z`, type: "decision", text: "x".repeat(900) + i }));
  const out = buildContextChips({ laneId: "mod", logEntries, work: Array.from({ length: 50 }, (_, i) => ({ workId: `w${i}`, nextAction: "y".repeat(900) })) });
  assert.ok(out.length <= CHIPS_MAX_CHARS);
  assert.ok(buildContextChips({ laneId: "mod", logEntries, maxChars: 500 }).length <= 500);
});
