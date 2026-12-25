import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_GAP_TAIL_ENTRIES,
  MAX_TIMELINE_ENTRIES,
  boundGapWindow,
  calcMissedSeqs,
  matchesFilter,
  mergeLiveItem,
  markTurnBoundary,
  sameGapAnchor,
  trimGapFront,
  trimOldestEntries,
} from "../src/timelineFilter.ts";

const row = (seq, type = "assistant_message", text = `m${seq}`) => ({
  seqStart: seq,
  seqEnd: seq,
  timestamp: new Date(Date.parse("2026-12-24T20:00:00Z") + seq * 1000).toISOString(),
  item: { type, text },
});

test("matchesFilter keeps timeline_gap visible under every filter", () => {
  const gapItem = { type: "timeline_gap", missedSeqs: 120 };
  for (const f of ["all", "text", "tools", "errors"]) {
    assert.equal(matchesFilter(gapItem, f), true, `timeline_gap must pass filter=${f}`);
  }
});

test("calcMissedSeqs computes skipped seqs between older entries and gap tail", () => {
  const older = [row(0), row(1), row(9)];
  const gap = [row(50), row(51)];
  assert.equal(calcMissedSeqs(older, gap), 40);
  assert.equal(calcMissedSeqs(older, [], { epoch: "runner", seq: 20 }), 10);
  assert.equal(calcMissedSeqs(older, [row(10)]), 0);
  assert.equal(calcMissedSeqs([], gap), 0);
});

test("trimGapFront caps post-gap tail, advances cursor, sets hasMore=true", () => {
  const older = [row(0), row(1)];
  const gapEntries = Array.from({ length: 420 }, (_, i) => row(100 + i));
  const gap = { entries: gapEntries, cursor: { epoch: "runner", seq: 100 }, epoch: "runner", hasMore: true, missedSeqs: 98 };
  const trimmed = trimGapFront(gap, MAX_GAP_TAIL_ENTRIES, older);
  assert.equal(trimmed.entries.length, MAX_GAP_TAIL_ENTRIES);
  assert.equal(trimmed.entries[0].seqStart, 160);
  assert.equal(trimmed.entries.at(-1).seqStart, 519);
  assert.deepEqual(trimmed.cursor, { epoch: "runner", seq: 160 });
  assert.equal(trimmed.hasMore, true);
  assert.equal(trimmed.missedSeqs, 158);
});

test("trimOldestEntries trims oldest rows and updates earliestCursor and hasMore", () => {
  const entries = Array.from({ length: 100 }, (_, i) => row(i));
  const res = trimOldestEntries(entries, 60, { epoch: "runner", seq: 0 }, "runner", false);
  assert.equal(res.trimmed, true);
  assert.equal(res.entries.length, 60);
  assert.equal(res.entries[0].seqStart, 40);
  assert.deepEqual(res.cursor, { epoch: "runner", seq: 40 });
  assert.equal(res.hasMore, true);
});

test("boundGapWindow keeps entries + gap <= MAX_TIMELINE_ENTRIES and preserves >=60 gap rows", () => {
  const older = Array.from({ length: 1000 }, (_, i) => row(i));
  const gapEntries = Array.from({ length: 400 }, (_, i) => row(2000 + i));
  const res = boundGapWindow({
    entries: older,
    cursor: { epoch: "runner", seq: 0 },
    epoch: "runner",
    hasMore: false,
    gap: { entries: gapEntries, cursor: { epoch: "runner", seq: 2000 }, epoch: "runner", hasMore: true, missedSeqs: 1000 },
    trimFront: true,
  });
  assert.ok(res.gap !== null);
  assert.equal(res.gap.entries.length, MAX_GAP_TAIL_ENTRIES);
  assert.equal(res.entries.length, MAX_TIMELINE_ENTRIES - MAX_GAP_TAIL_ENTRIES);
  assert.equal(res.entriesTrimmed, true);
  assert.equal(res.hasMore, true);
  assert.equal(res.cursor.seq, 1000 - (MAX_TIMELINE_ENTRIES - MAX_GAP_TAIL_ENTRIES));
  assert.equal(res.entries.length + res.gap.entries.length, MAX_TIMELINE_ENTRIES);
});

test("boundGapWindow promotes gap and clears banner if gap alone hits MAX_TIMELINE_ENTRIES", () => {
  const older = Array.from({ length: 100 }, (_, i) => row(i));
  const gapEntries = Array.from({ length: MAX_TIMELINE_ENTRIES + 50 }, (_, i) => row(5000 + i));
  const res = boundGapWindow({
    entries: older,
    cursor: { epoch: "runner", seq: 0 },
    epoch: "runner",
    hasMore: false,
    gap: { entries: gapEntries, cursor: { epoch: "runner", seq: 5000 }, epoch: "runner", hasMore: true, missedSeqs: 4900 },
    trimFront: false,
  });
  assert.equal(res.gap, null);
  assert.equal(res.entries.length, MAX_TIMELINE_ENTRIES);
  assert.equal(res.entries[0].seqStart, 5050);
  assert.equal(res.hasMore, true);
});

test("live SSE items and turn boundaries fold into gap tail without touching older entries", () => {
  const gapEntries = [row(500, "assistant_message", "Hello")];
  const withLive = mergeLiveItem(gapEntries, { type: "assistant_message", text: " world" }, "2026-12-24T20:10:00Z", 501);
  assert.equal(withLive.length, 1);
  assert.equal(withLive[0].item.text, "Hello world");
  const marked = markTurnBoundary(withLive);
  assert.equal(marked[0].turnEnd, true);
  const nextTurn = mergeLiveItem(marked, { type: "assistant_message", text: "Next" }, "2026-12-24T20:10:01Z", 502);
  assert.equal(nextTurn.length, 2);
});

test("sameGapAnchor accepts tail appends on the same gap and rejects front trims, epoch changes, or cursor moves", () => {
  const start = {
    entries: [row(100), row(101), row(102)],
    cursor: { epoch: "runner", seq: 100 },
    epoch: "runner",
  };
  assert.equal(sameGapAnchor(start, start), true);
  assert.equal(sameGapAnchor(start, {
    ...start,
    entries: [...start.entries, row(103), row(104)],
  }), true, "tail appends keep the gap anchor identical");
  assert.equal(sameGapAnchor(start, {
    ...start,
    entries: [row(101), row(102), row(103)],
    cursor: { epoch: "runner", seq: 101 },
  }), false, "front trim moves cursor and head entry");
  assert.equal(sameGapAnchor(start, {
    ...start,
    entries: [row(101), row(102)],
  }), false, "front trim moving head entry without cursor change must still be rejected");
  assert.equal(sameGapAnchor(start, {
    ...start,
    cursor: { epoch: "runner", seq: 101 },
  }), false, "cursor seq change must be rejected");
  assert.equal(sameGapAnchor(start, {
    ...start,
    epoch: "runner-2",
  }), false, "epoch change must be rejected");
  assert.equal(sameGapAnchor(start, {
    ...start,
    cursor: { epoch: "runner-2", seq: 100 },
  }), false, "cursor epoch change must be rejected");
  assert.equal(sameGapAnchor(start, null), false);
  assert.equal(sameGapAnchor(start, { ...start, entries: [] }), false);

  // Entries without numeric seq fall back to head reference identity.
  const noSeqHead = { item: { type: "assistant_message", text: "live" } };
  const noSeqGap = { entries: [noSeqHead], cursor: null, epoch: null };
  assert.equal(sameGapAnchor(noSeqGap, { entries: [noSeqHead, row(5)], cursor: null, epoch: null }), true);
  assert.equal(sameGapAnchor(noSeqGap, { entries: [{ item: { type: "assistant_message", text: "other" } }], cursor: null, epoch: null }), false);
});
