import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDonutSlices,
  cleanChangeTitle,
  countDonePieces,
  countReadyParts,
  countWorkingAgents,
  countWorkingParts,
  defaultSelectedPartId,
  DONUT_LIST_THRESHOLD,
  donutUsesListLabels,
  filterPromises,
  formatEasternClockWithSeconds,
  formatEasternTime,
  formatPartsCount,
  groupStatusLabel,
  lastChangeDisplay,
  missingPiecesText,
  otherPromisesOf,
  parseTimelinePromisesResponse,
  partAccessibleLabel,
  partDoneShare,
  pieceEvidenceLabel,
  PROMISE_SORT_KEY,
  PROMISE_SORT_OPTIONS,
  PROMISE_VIEW_KEY,
  PROMISE_VIEW_KEY_V2,
  promiseCompletionRatio,
  promiseGroupsWithParts,
  promiseLastChangedMs,
  promiseSummaryLine,
  readPromiseSortMode,
  readPromiseViewMode,
  safePartImageUrl,
  sortPromises,
  workerNamesText,
  writePromiseSortMode,
  writePromiseViewMode,
} from "../src/timelinePromiseLogic.ts";

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    raw: map,
  };
}

function sampleParts() {
  return [
    {
      id: "top-bar-and-rail",
      title: "Top bar and rail",
      groupId: "around",
      image: "/ui/promise/top-bar-and-rail.webp",
      pieces: [
        { id: "p1", text: "Top bar", done: true },
        { id: "p2", text: "Left rail", done: true },
      ],
      ready: true,
      working: [],
    },
    {
      id: "timeline",
      title: "Timeline",
      groupId: "running",
      image: "/ui/promise/timeline.webp",
      pieces: [
        { id: "p1", text: "Rows open to their pieces", done: true },
        { id: "p2", text: "Workers show where work is happening", done: true },
        { id: "p3", text: "Showing a promise and all its parts", done: false },
      ],
      ready: false,
      working: [{ agentId: "ag-1", title: "Hub UI" }],
    },
    {
      id: "wireframe",
      title: "Wireframe",
      groupId: "making",
      image: null,
      pieces: [
        { id: "p1", text: "Draw mockups", done: true },
        { id: "p2", text: "Accept or undo", done: false },
        { id: "p3", text: "Diff preview", done: false },
      ],
      ready: false,
      working: [],
    },
  ];
}

test("view mode storage defaults to floor, ignores legacy v1, and remembers explicit choices", () => {
  const store = makeMemoryStorage();
  assert.equal(readPromiseViewMode(store), "floor");
  store.setItem(PROMISE_VIEW_KEY, "map");
  assert.equal(readPromiseViewMode(store), "floor");
  writePromiseViewMode(store, "donut");
  assert.equal(readPromiseViewMode(store), "donut");
  assert.equal(store.raw.get(PROMISE_VIEW_KEY_V2), "donut");
  writePromiseViewMode(store, "timeline");
  assert.equal(readPromiseViewMode(store), "timeline");
  writePromiseViewMode(store, "floor");
  assert.equal(readPromiseViewMode(store), "floor");
  assert.equal(store.raw.get(PROMISE_VIEW_KEY_V2), "floor");
  store.setItem(PROMISE_VIEW_KEY_V2, "bogus");
  assert.equal(readPromiseViewMode(store), "floor");
  assert.equal(readPromiseViewMode(null), "floor");
});

test("parseTimelinePromisesResponse handles ok, sorting, empty, absent, and error states", () => {
  const okBody = JSON.stringify({
    promises: [
      { id: "p2", title: "Second", detail: "", order: 2, groups: [], parts: [], updatedAt: "2026-12-24T00:00:00Z" },
      { id: "p1", title: "First", detail: "Details", order: 1, groups: [{ id: "g1", title: "G1" }], parts: sampleParts(), updatedAt: "2026-12-24T00:00:00Z" },
    ],
  });
  const ok = parseTimelinePromisesResponse(200, "application/json; charset=utf-8", okBody);
  assert.equal(ok.kind, "ok");
  assert.deepEqual(ok.promises.map((p) => p.id), ["p1", "p2"]);

  const empty = parseTimelinePromisesResponse(200, "application/json", JSON.stringify({ promises: [] }));
  assert.deepEqual(empty, { kind: "ok", promises: [] });

  assert.deepEqual(parseTimelinePromisesResponse(404, "application/json", "{}"), { kind: "absent" });
  assert.deepEqual(parseTimelinePromisesResponse(200, "text/html; charset=utf-8", "<!doctype html>"), { kind: "absent" });

  const err500 = parseTimelinePromisesResponse(500, "application/json", JSON.stringify({ error: "boom" }));
  assert.equal(err500.kind, "error");
  assert.match(err500.message, /could not load/i);

  const errBadJson = parseTimelinePromisesResponse(200, "application/json", "{not json");
  assert.equal(errBadJson.kind, "error");

  const errWrongShape = parseTimelinePromisesResponse(200, "application/json", JSON.stringify({ items: [] }));
  assert.equal(errWrongShape.kind, "error");
});

test("parseTimelinePromisesResponse returns error for malformed 200 items instead of empty", () => {
  const cases = [
    // Missing or non-string id / title
    { promises: [{ title: "No id", groups: [], parts: [] }] },
    { promises: [{ id: 123, title: "Numeric id", groups: [], parts: [] }] },
    { promises: [{ id: "p1", title: 42, groups: [], parts: [] }] },
    { promises: [{ id: "p1", title: "   ", groups: [], parts: [] }] },
    { promises: [null] },
    { promises: ["bad"] },
    // Wrong type for groups / parts / pieces / working
    { promises: [{ id: "p1", title: "Bad groups", groups: "oops", parts: [] }] },
    { promises: [{ id: "p1", title: "Null groups", groups: null, parts: [] }] },
    { promises: [{ id: "p1", title: "Missing groups", parts: [] }] },
    { promises: [{ id: "p1", title: "Bad parts", groups: [], parts: {} }] },
    { promises: [{ id: "p1", title: "Null parts", groups: [], parts: null }] },
    { promises: [{ id: "p1", title: "Bad group entry", groups: ["g"], parts: [] }] },
    { promises: [{ id: "p1", title: "Bad part entry", groups: [], parts: [null] }] },
    { promises: [{ id: "p1", title: "Bad pieces", groups: [], parts: [{ id: "a", title: "A", pieces: "x", working: [] }] }] },
    { promises: [{ id: "p1", title: "Bad working", groups: [], parts: [{ id: "a", title: "A", pieces: [], working: {} }] }] },
    { promises: [{ id: "p1", title: "Bad piece item", groups: [], parts: [{ id: "a", title: "A", pieces: [{ text: "" }], working: [] }] }] },
    { promises: [{ id: "p1", title: "Bad worker item", groups: [], parts: [{ id: "a", title: "A", pieces: [], working: [42] }] }] },
    // Mix of valid and unusable item must fail the whole reply
    { promises: [{ id: "good", title: "Good", groups: [], parts: [] }, { id: "", title: "Bad", groups: [], parts: [] }] },
  ];
  for (const payload of cases) {
    const res = parseTimelinePromisesResponse(200, "application/json", JSON.stringify(payload));
    assert.equal(res.kind, "error", `Expected error for ${JSON.stringify(payload)}`);
    assert.match(res.message, /could not load/i);
  }

  // Genuinely empty list stays ok/empty
  assert.deepEqual(
    parseTimelinePromisesResponse(200, "application/json", JSON.stringify({ promises: [] })),
    { kind: "ok", promises: [] },
  );
});

test("counts, shares, missing text, and accessible labels", () => {
  const parts = sampleParts();
  assert.deepEqual(countReadyParts(parts), { ready: 1, total: 3 });
  assert.equal(formatPartsCount(parts), "1 of 3");
  assert.deepEqual(countDonePieces(parts[1].pieces), { done: 2, total: 3 });

  assert.equal(partDoneShare(parts[0]), 1);
  assert.ok(Math.abs(partDoneShare(parts[1]) - 2 / 3) < 1e-6);
  assert.ok(Math.abs(partDoneShare(parts[2]) - 1 / 3) < 1e-6);
  assert.equal(partDoneShare({ pieces: [], ready: false }), 0);
  assert.equal(partDoneShare({ pieces: [], ready: true }), 1);

  assert.equal(missingPiecesText(parts[0]), "Ready to check");
  assert.equal(missingPiecesText(parts[1]), "Showing a promise and all its parts");
  assert.equal(missingPiecesText(parts[2]), "Accept or undo · Diff preview");
  assert.equal(missingPiecesText({ pieces: [], ready: false }), "Not ready yet");

  assert.deepEqual(groupStatusLabel([]), { text: "No parts", allReady: false });
  assert.deepEqual(groupStatusLabel([parts[0]]), { text: "All ready", allReady: true });
  assert.deepEqual(groupStatusLabel(parts), { text: "1 of 3 ready", allReady: false });

  const label = partAccessibleLabel(parts[1]);
  assert.match(label, /Timeline/);
  assert.match(label, /Not ready/);
  assert.match(label, /2 of 3 pieces done/);
  assert.match(label, /1 agent working/);
  assert.match(label, /Hub UI/);
  assert.equal(workerNamesText(parts[1]), "Working: Hub UI");
  assert.equal(workerNamesText(parts[0]), "");
  assert.match(partAccessibleLabel(parts[0]), /Ready to check/);
});

test("defaultSelectedPartId picks first working, else first not ready, else first ready", () => {
  const parts = sampleParts();
  assert.equal(defaultSelectedPartId({ id: "a", title: "A", detail: "", order: 0, groups: [], parts, updatedAt: "" }), "timeline");

  const noWorking = parts.map((p) => ({ ...p, working: [] }));
  assert.equal(defaultSelectedPartId({ id: "a", title: "A", detail: "", order: 0, groups: [], parts: noWorking, updatedAt: "" }), "timeline");

  const allReady = parts.map((p) => ({ ...p, ready: true, working: [] }));
  assert.equal(defaultSelectedPartId({ id: "a", title: "A", detail: "", order: 0, groups: [], parts: allReady, updatedAt: "" }), "top-bar-and-rail");

  assert.equal(defaultSelectedPartId({ id: "a", title: "A", detail: "", order: 0, groups: [], parts: [], updatedAt: "" }), null);
});

test("promiseGroupsWithParts preserves order and buckets orphans into Other", () => {
  const groups = promiseGroupsWithParts({
    id: "p1",
    title: "UI complete",
    detail: "",
    order: 0,
    groups: [
      { id: "around", title: "Around every page" },
      { id: "running", title: "Running the work" },
    ],
    parts: sampleParts(),
    updatedAt: "",
  });
  assert.deepEqual(groups.map((g) => g.title), ["Around every page", "Running the work", "Other"]);
  assert.equal(groups[0].allReady, true);
  assert.equal(groups[0].statusText, "All ready");
  assert.equal(groups[2].parts[0].id, "wireframe");
});

test("buildDonutSlices handles zero, one, and 40+ parts and switches to list labels past threshold", () => {
  const angleDiff = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
  const assertArc = (path, { cx, cy, rInner, rOuter, startAngle, endAngle, expectedLargeArc }, label) => {
    const m = /^M ([-\d.]+) ([-\d.]+) A ([-\d.]+) ([-\d.]+) 0 ([01]) 1 ([-\d.]+) ([-\d.]+) L ([-\d.]+) ([-\d.]+) A ([-\d.]+) ([-\d.]+) 0 ([01]) 0 ([-\d.]+) ([-\d.]+) Z$/.exec(path);
    assert.ok(m, `${label}: unexpected arc path: ${path}`);
    const [, x0, y0, rxOut, ryOut, largeOut, x1, y1, , , rxIn, ryIn, largeIn] = m.map(Number);
    assert.equal(rxOut, rOuter, `${label}: outer rx`);
    assert.equal(ryOut, rOuter, `${label}: outer ry`);
    assert.equal(rxIn, rInner, `${label}: inner rx`);
    assert.equal(ryIn, rInner, `${label}: inner ry`);
    assert.equal(largeOut, expectedLargeArc, `${label}: outer largeArc`);
    assert.equal(largeIn, expectedLargeArc, `${label}: inner largeArc`);
    assert.ok(angleDiff(Math.atan2(y0 - cy, x0 - cx), startAngle) < 0.002, `${label}: start point angle`);
    assert.ok(angleDiff(Math.atan2(y1 - cy, x1 - cx), endAngle) < 0.002, `${label}: end point angle`);
  };

  const zero = buildDonutSlices([], { cx: 300, cy: 250, rInner: 80, rOuter: 150, labelRadius: 180 });
  assert.deepEqual(zero, []);

  const parts = [
    { id: "a", title: "A", groupId: "g", image: null, pieces: [{ id: "1", text: "x", done: false }], ready: false, working: [] },
    { id: "b", title: "B", groupId: "g", image: null, pieces: [{ id: "1", text: "x", done: true }], ready: true, working: [] },
  ];
  const slices = buildDonutSlices(parts, { cx: 300, cy: 250, rInner: 80, rOuter: 150, labelRadius: 180 });
  assert.equal(slices.length, 2);
  assert.equal(slices[0].fillPath, "");
  assert.equal(slices[1].fillPath, slices[1].outerPath);
  const twoSweep = Math.PI - 0.045;
  for (const [i, s] of slices.entries()) {
    assert.ok(Math.abs((s.endAngle - s.startAngle) - twoSweep) < 1e-9, `slice ${i} sweep`);
    assert.ok(Math.abs(s.midAngle - (s.startAngle + s.endAngle) / 2) < 1e-9, `slice ${i} midAngle`);
    assertArc(s.outerPath, { cx: 300, cy: 250, rInner: 80, rOuter: 150, startAngle: s.startAngle, endAngle: s.endAngle, expectedLargeArc: 0 }, `slice ${i}`);
  }
  assert.ok(Math.abs((slices[1].startAngle - slices[0].endAngle) - 0.045) < 1e-9, "gap between 2 slices");
  assert.ok(Math.abs(((slices[1].endAngle - slices[0].startAngle) + 0.045) - Math.PI * 2) < 1e-9, "total span of 2 slices");

  const single = buildDonutSlices([parts[1]], { cx: 300, cy: 250, rInner: 80, rOuter: 150, labelRadius: 180 });
  assert.equal(single.length, 1);
  assert.ok(Math.abs(single[0].startAngle - (-Math.PI / 2)) < 1e-9);
  assert.ok(Math.abs((single[0].endAngle - single[0].startAngle) - Math.PI * 2) < 1e-9);
  assertArc(single[0].outerPath, { cx: 300, cy: 250, rInner: 80, rOuter: 150, startAngle: single[0].startAngle, endAngle: single[0].endAngle - 0.0001, expectedLargeArc: 1 }, "single slice");

  const many = Array.from({ length: 42 }, (_, i) => ({
    id: `p-${i}`,
    title: `Part ${i + 1}`,
    groupId: "g",
    image: null,
    pieces: [{ id: "1", text: "x", done: i % 2 === 0 }],
    ready: i % 2 === 0,
    working: [],
  }));
  const manyGap = 0.025;
  const manySlices = buildDonutSlices(many, { cx: 350, cy: 250, rInner: 94, rOuter: 172, labelRadius: 202, gapRad: manyGap });
  assert.equal(manySlices.length, 42);
  const expectedSweep = (Math.PI * 2) / 42 - manyGap;
  for (let i = 0; i < manySlices.length; i += 1) {
    const s = manySlices[i];
    assert.ok(s.endAngle > s.startAngle, `many[${i}] positive sweep`);
    assert.ok(Math.abs((s.endAngle - s.startAngle) - expectedSweep) < 1e-9, `many[${i}] expected sweep`);
    assertArc(s.outerPath, { cx: 350, cy: 250, rInner: 94, rOuter: 172, startAngle: s.startAngle, endAngle: s.endAngle, expectedLargeArc: 0 }, `many[${i}]`);
    if (i > 0) {
      assert.ok(Math.abs((s.startAngle - manySlices[i - 1].endAngle) - manyGap) < 1e-9, `many[${i}] gap`);
    }
  }
  assert.ok(Math.abs(((manySlices[41].endAngle - manySlices[0].startAngle) + manyGap) - Math.PI * 2) < 1e-9, "many total span");
  assert.equal(donutUsesListLabels(15), false);
  assert.equal(donutUsesListLabels(DONUT_LIST_THRESHOLD), false);
  assert.equal(donutUsesListLabels(42), true);
});

test("safePartImageUrl accepts only /ui/promise/<safe-name> and rejects everything else", () => {
  assert.equal(safePartImageUrl("/ui/promise/home.webp"), "/ui/promise/home.webp");
  assert.equal(safePartImageUrl("/ui/promise/top-bar_v2.PNG"), "/ui/promise/top-bar_v2.PNG");
  assert.equal(safePartImageUrl("  /ui/promise/timeline.webp  "), "/ui/promise/timeline.webp");

  // Reject protocol-relative, http(s), dot-only, traversal, query/hash, other paths, dangerous schemes
  assert.equal(safePartImageUrl("//evil.example/a.webp"), null);
  assert.equal(safePartImageUrl("//ui/promise/a.webp"), null);
  assert.equal(safePartImageUrl("http://example.com/a.webp"), null);
  assert.equal(safePartImageUrl("https://example.com/a.webp"), null);
  assert.equal(safePartImageUrl("/ui/promise/."), null);
  assert.equal(safePartImageUrl("/ui/promise/.."), null);
  assert.equal(safePartImageUrl("/ui/promise/..."), null);
  assert.equal(safePartImageUrl("/ui/promise/../secret.png"), null);
  assert.equal(safePartImageUrl("/ui/promise/sub/a.webp"), null);
  assert.equal(safePartImageUrl("/ui/promise/a.webp?x=1"), null);
  assert.equal(safePartImageUrl("/ui/promise/a.webp#hash"), null);
  assert.equal(safePartImageUrl("/ui/other/a.webp"), null);
  assert.equal(safePartImageUrl("/a.webp"), null);
  assert.equal(safePartImageUrl("javascript:alert(1)"), null);
  assert.equal(safePartImageUrl("data:image/png;base64,abc"), null);
  assert.equal(safePartImageUrl(""), null);
  assert.equal(safePartImageUrl(null), null);

  const others = otherPromisesOf([
    { id: "a", title: "A", detail: "", order: 0, groups: [], parts: [], updatedAt: "" },
    { id: "b", title: "B", detail: "", order: 1, groups: [], parts: [], updatedAt: "" },
  ], "a");
  assert.deepEqual(others.map((p) => p.id), ["b"]);
});

test("parseTimelinePromisesResponse accepts new live fields, missing fields, and drops malformed optional metadata", () => {
  const payload = {
    workingUnavailable: true,
    promises: [
      {
        id: "p1",
        title: "Live",
        detail: "",
        order: 1,
        updatedAt: "2026-12-25T00:00:00Z",
        groups: [{ id: "g1", title: "G1" }],
        parts: [
          {
            id: "full",
            title: "Full",
            groupId: "g1",
            image: null,
            features: ["Timeline", "  ", 42],
            paths: ["src/Timeline", ""],
            lastChange: {
              at: "2026-12-24T15:30:00Z",
              commit: "abc1234",
              title: "Merge feat-tl: show live status (@hub idea-42)",
            },
            ready: false,
            working: [{ agentId: "a1", title: "Worker 1" }],
            pieces: [
              { id: "m1", text: "Merged", done: true, evidence: { kind: "merge", commit: "abc1234", at: "2026-12-24T15:30:00Z" } },
              { id: "h1", text: "Manual", done: true, evidence: { kind: "manual", at: "2026-12-24T16:00:00Z" } },
              { id: "n1", text: "Legacy", done: true },
              { id: "bad1", text: "Bad ev kind", done: true, evidence: { kind: "guess", at: "2026-12-24T16:00:00Z" } },
              { id: "bad2", text: "Bad ev date", done: true, evidence: { kind: "merge", at: "not-a-date" } },
              { id: "bad3", text: "Bad ev shape", done: true, evidence: "oops" },
            ],
          },
          {
            id: "bad-lc",
            title: "Bad lastChange",
            groupId: "g1",
            image: null,
            features: "not-an-array",
            paths: [123],
            lastChange: { at: "nope", commit: "abc1234", title: "bad" },
            ready: false,
            working: [],
            pieces: [],
          },
        ],
      },
    ],
  };

  const parsed = parseTimelinePromisesResponse(200, "application/json", JSON.stringify(payload));
  assert.equal(parsed.kind, "ok");
  assert.equal(parsed.workingUnavailable, true);
  const full = parsed.promises[0].parts[0];
  assert.deepEqual(full.features, ["Timeline"]);
  assert.deepEqual(full.paths, ["src/Timeline"]);
  assert.deepEqual(full.lastChange, {
    at: "2026-12-24T15:30:00Z",
    commit: "abc1234",
    title: "Merge feat-tl: show live status (@hub idea-42)",
  });
  assert.deepEqual(full.pieces[0].evidence, { kind: "merge", commit: "abc1234", at: "2026-12-24T15:30:00Z" });
  assert.deepEqual(full.pieces[1].evidence, { kind: "manual", at: "2026-12-24T16:00:00Z" });
  assert.equal(full.pieces[2].evidence, undefined);
  assert.equal(full.pieces[3].evidence, undefined);
  assert.equal(full.pieces[4].evidence, undefined);
  assert.equal(full.pieces[5].evidence, undefined);

  const badLc = parsed.promises[0].parts[1];
  assert.equal(badLc.features, undefined);
  assert.equal(badLc.paths, undefined);
  assert.equal(badLc.lastChange, undefined);

  const notBoolFlag = parseTimelinePromisesResponse(200, "application/json", JSON.stringify({
    workingUnavailable: "yes",
    promises: [],
  }));
  assert.deepEqual(notBoolFlag, { kind: "ok", promises: [] });

  const staleOk = parseTimelinePromisesResponse(200, "application/json", JSON.stringify({
    gitStatus: { stale: true, asOf: "2026-12-25T06:20:00Z", reason: "git-failed" },
    promises: [],
  }));
  assert.deepEqual(staleOk, {
    kind: "ok",
    promises: [],
    gitStatus: { stale: true, asOf: "2026-12-25T06:20:00Z", reason: "git-failed" },
  });

  const freshIgnored = parseTimelinePromisesResponse(200, "application/json", JSON.stringify({
    gitStatus: { stale: false, asOf: "2026-12-25T06:20:00Z" },
    promises: [],
  }));
  assert.deepEqual(freshIgnored, { kind: "ok", promises: [] });

  const badAsOf = parseTimelinePromisesResponse(200, "application/json", JSON.stringify({
    gitStatus: { stale: true, asOf: "not-a-date", reason: "unknown" },
    promises: [],
  }));
  assert.deepEqual(badAsOf, {
    kind: "ok",
    promises: [],
    gitStatus: { stale: true, asOf: null },
  });
});

test("Eastern time, change title stripping, and piece evidence wording helpers", () => {
  assert.equal(cleanChangeTitle("Merge hub-promise-live: live map (@vibesquad idea-3705)"), "live map");
  assert.equal(cleanChangeTitle("Merge unit-and-phone-lock-release-3705: release phone (@vibesquad @android-app idea-3705)"), "release phone");
  assert.equal(cleanChangeTitle("Merge branch 'feat-x': keep (parens) inside (@bug idea-9)"), "keep (parens) inside");
  assert.equal(cleanChangeTitle("Initial commit"), "Initial commit");
  assert.equal(cleanChangeTitle(""), "");

  const nowMs = Date.parse("2026-12-25T15:00:00Z"); // 10:00 AM ET (EST)
  assert.equal(formatEasternTime("2026-12-25T13:05:00Z", nowMs), "8:05 AM ET");
  assert.equal(formatEasternTime("2026-12-21T15:30:00Z", nowMs), "Dec 21, 10:30 AM ET");
  assert.equal(formatEasternTime("bad-date", nowMs), null);
  assert.equal(formatEasternClockWithSeconds(Date.parse("2026-12-25T13:05:42Z")), "8:05:42 AM ET");

  assert.deepEqual(lastChangeDisplay({
    at: "2026-12-25T13:05:00Z",
    commit: "abc1234",
    title: "Merge feat-a: clean title (@hub idea-12)",
  }, nowMs), { time: "8:05 AM ET", title: "clean title" });
  assert.equal(lastChangeDisplay(undefined, nowMs), null);

  assert.equal(pieceEvidenceLabel({ done: false, evidence: { kind: "manual", at: "2026-12-25T13:05:00Z" } }, nowMs), null);
  assert.equal(pieceEvidenceLabel({ done: true, evidence: { kind: "merge", commit: "abc", at: "2026-12-25T13:05:00Z" } }, nowMs), "Finished 8:05 AM ET");
  assert.equal(pieceEvidenceLabel({ done: true, evidence: { kind: "manual", at: "2026-12-25T13:05:00Z" } }, nowMs), "Marked done by hand 8:05 AM ET");
  assert.equal(pieceEvidenceLabel({ done: true, evidence: { kind: "manual", at: "bad-date" } }, nowMs), "Marked done by hand");
  assert.equal(pieceEvidenceLabel({ done: true }, nowMs), "Marked done, no record of when");
  assert.equal(pieceEvidenceLabel({ done: true, evidence: { kind: "merge", at: "bad-date" } }, nowMs), "Marked done, no record of when");

  assert.match(partAccessibleLabel(sampleParts()[0], true), /could not load who is working/i);
});

test("promise sort storage defaults to order and remembers valid choices", () => {
  const store = makeMemoryStorage();
  assert.equal(readPromiseSortMode(store), "order");
  for (const opt of PROMISE_SORT_OPTIONS) {
    writePromiseSortMode(store, opt.id);
    assert.equal(readPromiseSortMode(store), opt.id);
    assert.equal(store.raw.get(PROMISE_SORT_KEY), opt.id);
  }
  store.setItem(PROMISE_SORT_KEY, "invalid-sort");
  assert.equal(readPromiseSortMode(store), "order");
  assert.equal(readPromiseSortMode(null), "order");
});

test("sortPromises handles order, closest, recent, working, ties, missing dates, and empty parts", () => {
  const mkPart = (id, ready, workingCount = 0, lastChangeAt = null, evidenceAt = null) => ({
    id,
    title: `Part ${id}`,
    groupId: "g",
    image: null,
    ready,
    working: Array.from({ length: workingCount }, (_, i) => ({ agentId: `${id}-w${i}`, title: `W${i}` })),
    ...(lastChangeAt ? { lastChange: { at: lastChangeAt, commit: "abc", title: "change" } } : {}),
    pieces: [
      {
        id: `${id}-pc1`,
        text: "Piece",
        done: ready,
        ...(evidenceAt ? { evidence: { kind: "merge", at: evidenceAt, commit: "def" } } : {}),
      },
    ],
  });

  const list = [
    {
      id: "p-empty",
      title: "Empty",
      detail: "",
      order: 1,
      updatedAt: "",
      groups: [],
      parts: [],
    },
    {
      id: "p-half-old",
      title: "Half old",
      detail: "",
      order: 3,
      updatedAt: "2026-12-20T10:00:00Z",
      groups: [],
      parts: [mkPart("a1", true), mkPart("a2", false, 1)],
    },
    {
      id: "p-half-tie-earlier",
      title: "Half tie earlier",
      detail: "",
      order: 2,
      updatedAt: "not-a-date",
      groups: [],
      parts: [
        mkPart("b1", true, 0, null, "2026-12-25T15:00:00Z"),
        mkPart("b2", false, 1),
      ],
    },
    {
      id: "p-mostly-done",
      title: "Mostly done",
      detail: "",
      order: 4,
      updatedAt: "2026-12-22T00:00:00Z",
      groups: [],
      parts: [
        mkPart("c1", true, 0, "2026-12-24T12:00:00Z"),
        mkPart("c2", true),
        mkPart("c3", true),
        mkPart("c4", false, 2),
      ],
    },
    {
      id: "p-busy",
      title: "Busy",
      detail: "",
      order: 5,
      updatedAt: "2026-12-24T12:00:00Z",
      groups: [],
      parts: [
        mkPart("d1", false, 1),
        mkPart("d2", false, 1),
        mkPart("d3", false, 1),
      ],
    },
    {
      id: "p-nodate",
      title: "No date",
      detail: "",
      order: 0,
      updatedAt: "   ",
      groups: [],
      parts: [mkPart("e1", false)],
    },
  ];

  const origIds = list.map((p) => p.id);

  // Helpers
  assert.equal(countWorkingParts(list[4].parts), 3);
  assert.equal(countWorkingAgents(list[3].parts), 2);
  assert.equal(promiseCompletionRatio(list[0].parts), -1);
  assert.equal(promiseCompletionRatio(list[3].parts), 0.75);
  assert.equal(promiseLastChangedMs(list[0]), null);
  assert.equal(promiseLastChangedMs(list[5]), null);
  assert.equal(promiseLastChangedMs(list[2]), Date.parse("2026-12-25T15:00:00Z"));
  assert.equal(promiseLastChangedMs(list[3]), Date.parse("2026-12-24T12:00:00Z"));

  // Our order
  assert.deepEqual(
    sortPromises(list, "order").map((p) => p.id),
    ["p-nodate", "p-empty", "p-half-tie-earlier", "p-half-old", "p-mostly-done", "p-busy"],
  );

  // Closest to done (empty last; 0.5 tie falls back to order: 2 before 3; 0 before -1)
  assert.deepEqual(
    sortPromises(list, "closest").map((p) => p.id),
    ["p-mostly-done", "p-half-tie-earlier", "p-half-old", "p-nodate", "p-busy", "p-empty"],
  );

  // Recently changed (tie at 2026-12-24T12:00:00Z falls back to order 4 before 5; missing/invalid last by order 0 before 1)
  assert.deepEqual(
    sortPromises(list, "recent").map((p) => p.id),
    ["p-half-tie-earlier", "p-mostly-done", "p-busy", "p-half-old", "p-nodate", "p-empty"],
  );

  // Being worked on (3 parts > 1 part; 1-part ties broken by agents 2 > 1, then order 2 < 3; 0-part ties by order 0 < 1)
  assert.deepEqual(
    sortPromises(list, "working").map((p) => p.id),
    ["p-busy", "p-mostly-done", "p-half-tie-earlier", "p-half-old", "p-nodate", "p-empty"],
  );

  // Must not mutate input
  assert.deepEqual(list.map((p) => p.id), origIds);
});

test("promiseSummaryLine reports accurate short status for every state", () => {
  const mk = (parts) => ({ parts });
  const p = (id, title, ready, working = 0) => ({
    id,
    title,
    groupId: "g",
    image: null,
    pieces: [],
    ready,
    working: Array.from({ length: working }, (_, i) => ({ agentId: `${id}-${i}`, title: `A${i}` })),
  });

  assert.equal(promiseSummaryLine(mk([])), "No parts listed");
  assert.equal(promiseSummaryLine(mk([p("a", "A", true), p("b", "B", true)])), "All ready to check");
  assert.equal(promiseSummaryLine(mk([p("a", "A", false, 1), p("b", "B", false, 1), p("c", "C", false, 1)])), "3 being worked on");
  assert.equal(promiseSummaryLine(mk([p("a", "A", false, 1), p("b", "B", true)]), true), "Still open: A");
  assert.equal(promiseSummaryLine(mk([p("a", "Timeline", false), p("b", "Home", true)])), "Still open: Timeline");
  assert.equal(promiseSummaryLine(mk([p("a", "Alpha", false), p("b", "Beta", false)])), "2 open: Alpha, Beta");
  assert.equal(promiseSummaryLine(mk([p("a", "Alpha", false), p("b", "Beta", false), p("c", "Gamma", false)])), "3 open: Alpha, Beta…");
});

test("filterPromises filters case-insensitively on title and detail without mutating input", () => {
  const list = [
    { id: "p1", title: "UI Complete", detail: "Screens match approved designs.", order: 1, groups: [], parts: [], updatedAt: "" },
    { id: "p2", title: "One Chat Solid", detail: "Messages arrive reliably.", order: 2, groups: [], parts: [], updatedAt: "" },
    { id: "p3", title: "Release Ready", detail: "Signed packages build cleanly.", order: 3, groups: [], parts: [], updatedAt: "" },
  ];
  assert.deepEqual(filterPromises(list, "").map((p) => p.id), ["p1", "p2", "p3"]);
  assert.deepEqual(filterPromises(list, "   ").map((p) => p.id), ["p1", "p2", "p3"]);
  assert.deepEqual(filterPromises(list, "chat").map((p) => p.id), ["p2"]);
  assert.deepEqual(filterPromises(list, "SIGNED").map((p) => p.id), ["p3"]);
  assert.deepEqual(filterPromises(list, "approved").map((p) => p.id), ["p1"]);
  assert.deepEqual(filterPromises(list, "no-such-promise"), []);
  assert.deepEqual(list.map((p) => p.id), ["p1", "p2", "p3"]);
});

test("sortPromises working mode handles missing worker data and workingUnavailable deterministically", () => {
  const mkPart = (id, working) => ({ id, title: id, groupId: "g", image: null, pieces: [], ready: false, working });
  const list = [
    {
      id: "missing-working",
      title: "Missing working field",
      detail: "",
      order: 1,
      groups: [],
      parts: [mkPart("m1", undefined), mkPart("m2", null)],
      updatedAt: "",
    },
    {
      id: "empty-working",
      title: "Empty working",
      detail: "",
      order: 2,
      groups: [],
      parts: [mkPart("e1", [])],
      updatedAt: "",
    },
    {
      id: "missing-parts",
      title: "Missing parts array",
      detail: "",
      order: 0,
      groups: [],
      parts: undefined,
      updatedAt: "",
    },
    {
      id: "active-worker",
      title: "Active worker",
      detail: "",
      order: 3,
      groups: [],
      parts: [mkPart("a1", [{ agentId: "w1", title: "W1" }]), mkPart("a2", undefined)],
      updatedAt: "",
    },
  ];

  assert.equal(countWorkingParts(list[0].parts), 0);
  assert.equal(countWorkingAgents(list[0].parts), 0);
  assert.equal(countWorkingParts(list[2].parts), 0);
  assert.equal(countWorkingAgents(list[2].parts), 0);
  assert.equal(countWorkingParts(list[3].parts), 1);
  assert.equal(countWorkingAgents(list[3].parts), 1);

  // Active worker sorts first; missing/empty worker data falls back by order (0, 1, 2)
  assert.deepEqual(
    sortPromises(list, "working").map((p) => p.id),
    ["active-worker", "missing-parts", "missing-working", "empty-working"],
  );

  // When workingUnavailable is true, ignore stale worker arrays and fall back strictly to order
  assert.deepEqual(
    sortPromises(list, "working", { workingUnavailable: true }).map((p) => p.id),
    ["missing-parts", "missing-working", "empty-working", "active-worker"],
  );
});
