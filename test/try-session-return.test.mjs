import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { readTryMarks } from "../src/shellV2TryMonitorLogic.ts";
import {
  canJumpToTarget,
  describeMarkReturn,
  fetchTryMarksWithBookmarks,
  getUnresolvedSessionMarks,
  isSamePlace,
  isUnresolvedSessionMark,
  isUnresolvedStatus,
  markSessionScope,
  pickNextUnresolved,
  readTryMarkBookmarks,
  resolveTryMarkTarget,
  targetShortLabel,
} from "../src/trySessionReturn.ts";

const baseCard = (id, patch = {}) => ({
  id,
  teamId: "demo",
  source: "owner-playtest",
  intent: "apply",
  status: "inbox",
  createdAt: `2027-01-01T14:0${id.slice(-1)}:00Z`,
  text: `[Owner playtest]\nNote ${id}\n\n**Telemetry**\n`,
  telemetry: {
    versionId: "pv_demo0001",
    bucket: "change",
    mark: {
      shape: "circle",
      from: { x: 0.2, y: 0.2 },
      to: { x: 0.4, y: 0.4 },
      at: 18,
      session: "sess-1",
      versionId: "pv_demo0001",
      place: "/#boss",
      scroll: [0, 640],
    },
  },
  ...patch,
});

test("readTryMarkBookmarks prefers telemetry.bookmark, falls back to telemetry.scene, and guards unsafe paths", () => {
  const cards = [
    baseCard("c1", { telemetry: { versionId: "pv_demo0001", scene: "/old-scene", bookmark: { scene: "/level-2#boss", encounterId: "boss-1" } } }),
    baseCard("c2", { telemetry: { versionId: "pv_demo0001", scene: "/#vault" } }),
    baseCard("c3", { telemetry: { versionId: "pv_demo0001", bookmark: { scene: "res://scenes/boss.tscn", encounterId: "godot-boss" } } }),
    baseCard("c4", { telemetry: { versionId: "pv_demo0001", bookmark: { scene: "https://evil.example/" } } }),
    baseCard("c5", { teamId: "other", telemetry: { versionId: "pv_demo0001", scene: "/other" } }),
    baseCard("c6", { source: "agent", telemetry: { versionId: "pv_demo0001", scene: "/agent" } }),
    baseCard("c7", { createdAt: "invalid", telemetry: { versionId: "pv_demo0001", scene: "/bad-date" } }),
    null,
  ];
  const map = readTryMarkBookmarks(cards, "Demo");
  assert.deepEqual(map.c1, {
    place: { place: "/level-2#boss", scroll: [0, 0] },
    sceneLabel: "/level-2#boss",
    encounterId: "boss-1",
    source: "bookmark",
  });
  assert.deepEqual(map.c2, {
    place: { place: "/#vault", scroll: [0, 0] },
    sceneLabel: "/#vault",
    encounterId: null,
    source: "scene",
  });
  assert.deepEqual(map.c3, {
    place: null,
    sceneLabel: "res://scenes/boss.tscn",
    encounterId: "godot-boss",
    source: "bookmark",
  });
  assert.deepEqual(map.c4, {
    place: null,
    sceneLabel: "https://evil.example/",
    encounterId: null,
    source: "bookmark",
  });
  assert.equal("c5" in map, false);
  assert.equal("c6" in map, false);
  assert.equal("c7" in map, false);
});

test("fetchTryMarksWithBookmarks reads inbox with GET/no-store and rejects malformed responses", async () => {
  const { signal } = new AbortController();
  const seen = [];
  const res = await fetchTryMarksWithBookmarks("Demo", signal, async (url, init) => {
    seen.push({ url, method: init?.method ?? "GET", cache: init?.cache });
    return Response.json({ ok: true, cards: [baseCard("c1", { telemetry: { versionId: "pv_demo0001", scene: "/#dock" } })] });
  });
  assert.deepEqual(seen, [{ url: "/__vibesquad/inbox?teamId=Demo", method: "GET", cache: "no-store" }]);
  assert.equal(res.marks.length, 1);
  assert.equal(res.bookmarks.c1.place?.place, "/#dock");
  await assert.rejects(fetchTryMarksWithBookmarks("Demo", signal, async () => new Response(null, { status: 500 })), /Could not load marks/);
  await assert.rejects(fetchTryMarksWithBookmarks("Demo", signal, async () => Response.json({ ok: false })), /Could not load marks/);
});

test("getUnresolvedSessionMarks returns only active unresolved feedback from the current session", () => {
  const cards = [
    baseCard("c1"), // Waiting for Bugs, sess-1 -> YES
    baseCard("c2", { deliveredAt: "2027-01-01T14:02:00Z" }), // With Bugs, sess-1 -> YES
    baseCard("c3", { status: "handed-off" }), // Handed off, sess-1 -> YES
    baseCard("c4", { intent: "note", telemetry: { ...baseCard("c4").telemetry, bucket: "keep" } }), // Kept -> NO
    baseCard("c5", { intent: "note", telemetry: { ...baseCard("c5").telemetry, bucket: "next" } }), // Saved for next -> NO
    baseCard("c6", { status: "archived" }), // Closed -> NO
    baseCard("c7", { status: "rejected" }), // Turned down -> NO
    baseCard("c8", { telemetry: { ...baseCard("c8").telemetry, mark: { ...baseCard("c8").telemetry.mark, session: "other-session" } } }), // other session -> NO
    baseCard("c9", { telemetry: { versionId: "pv_demo0001", scene: "/#dock" } }), // mark: null (no session) -> NO
  ];
  const marks = readTryMarks(cards, "demo");
  const items = getUnresolvedSessionMarks(marks, "sess-1", ["card:c2"]);
  assert.deepEqual(items.map(item => [item.mark.cardId, item.mark.n, item.mark.status]), [
    ["c1", 1, "Waiting for Bugs"],
    ["c3", 3, "Handed off"],
  ]);
  assert.equal(isUnresolvedSessionMark(marks[0], ""), false);
  assert.equal(isUnresolvedSessionMark(marks[0], "sess-2"), false);
  assert.equal(isUnresolvedSessionMark(marks[0], "sess-1"), true);
  assert.equal(markSessionScope(marks[0], "sess-1"), "current");
  assert.equal(markSessionScope(marks[7], "sess-1"), "earlier");
  assert.equal(markSessionScope(marks[8], "sess-1"), "earlier");
  assert.equal(isUnresolvedStatus("Waiting for Bugs"), true);
  assert.equal(isUnresolvedStatus("With Bugs"), true);
  assert.equal(isUnresolvedStatus("Handed off"), true);
  assert.equal(isUnresolvedStatus("Closed"), false);
  assert.equal(isUnresolvedStatus("Kept"), false);
  assert.equal(isSamePlace({ place: "/#boss", scroll: [0, 640] }, { place: "/#boss", scroll: [0, 640] }), true);
  assert.equal(isSamePlace({ place: "/#boss", scroll: [0, 640] }, { place: "/#boss", scroll: [0, 100] }), false);
  assert.equal(isSamePlace({ place: "/#boss", scroll: [0, 640] }, null), false);
});

test("pickNextUnresolved cycles forward and backward with wrap-around", () => {
  const marks = readTryMarks([baseCard("c1"), baseCard("c2"), baseCard("c3")], "demo");
  const items = getUnresolvedSessionMarks(marks, "sess-1");
  assert.equal(pickNextUnresolved([], null, 1), null);
  assert.equal(pickNextUnresolved(items, null, 1)?.mark.cardId, "c1");
  assert.equal(pickNextUnresolved(items, null, -1)?.mark.cardId, "c3");
  assert.equal(pickNextUnresolved(items, "c1", 1)?.mark.cardId, "c2");
  assert.equal(pickNextUnresolved(items, "c3", 1)?.mark.cardId, "c1");
  assert.equal(pickNextUnresolved(items, "c1", -1)?.mark.cardId, "c3");
});

test("resolveTryMarkTarget prioritizes marked frame, then safe bookmark, then honest missing frame", () => {
  const cards = [
    baseCard("c1", { telemetry: { ...baseCard("c1").telemetry, bookmark: { scene: "/fallback", encounterId: "boss-1" } } }),
    baseCard("c2", { telemetry: { versionId: "pv_demo0001", bookmark: { scene: "/#vault", encounterId: "vault-2" } } }),
    baseCard("c3", { telemetry: { versionId: "pv_demo0001", mark: { shape: "mark", from: { x: 0.5, y: 0.5 }, to: { x: 0.5, y: 0.5 }, at: 9, session: "sess-1", versionId: "pv_demo0001" }, bookmark: { scene: "res://scenes/boss.tscn" } } }),
    baseCard("c4", { telemetry: { versionId: "pv_demo0001" } }),
    baseCard("c5", { telemetry: { versionId: "pv_demo0001", mark: { shape: "mark", from: { x: 0.5, y: 0.5 }, to: { x: 0.5, y: 0.5 }, at: 12, session: "sess-1", versionId: "pv_demo0001" } } }),
  ];
  const marks = readTryMarks(cards, "demo");
  const bookmarks = readTryMarkBookmarks(cards, "demo");

  const t1 = resolveTryMarkTarget(marks[0], bookmarks.c1);
  assert.equal(t1.kind, "marked-frame");
  assert.equal(canJumpToTarget(t1), true);
  assert.deepEqual(t1.place, { place: "/#boss", scroll: [0, 640] });
  assert.equal(t1.encounterId, "boss-1");
  assert.equal(targetShortLabel(t1), "Frame /#boss · boss-1");

  const t2 = resolveTryMarkTarget(marks[1], bookmarks.c2);
  assert.equal(t2.kind, "bookmark");
  assert.equal(canJumpToTarget(t2), true);
  assert.equal(t2.hasSpot, false);
  assert.equal(targetShortLabel(t2), "Bookmark /#vault · vault-2");

  const t3 = resolveTryMarkTarget(marks[2], bookmarks.c3);
  assert.equal(t3.kind, "missing-frame");
  assert.equal(canJumpToTarget(t3), false);
  assert.equal(t3.reason, "non-navigable-bookmark");
  assert.equal(t3.sceneLabel, "res://scenes/boss.tscn");
  assert.equal(targetShortLabel(t3), "Missing frame · res://scenes/boss.tscn");

  const t4 = resolveTryMarkTarget(marks[3], bookmarks.c4);
  assert.equal(t4.kind, "missing-frame");
  assert.equal(t4.reason, "no-spot-no-frame");
  assert.equal(targetShortLabel(t4), "Missing frame");

  const t5 = resolveTryMarkTarget(marks[4], bookmarks.c5);
  assert.equal(t5.kind, "missing-frame");
  assert.equal(t5.reason, "no-frame");
});

test("describeMarkReturn stays honest about missing frames and unconfirmed navigation", () => {
  const cards = [
    baseCard("c1"),
    baseCard("c2", { telemetry: { versionId: "pv_demo0001", bookmark: { scene: "/#vault" } } }),
    baseCard("c3", { telemetry: { versionId: "pv_demo0001", mark: { shape: "mark", from: { x: 0.5, y: 0.5 }, to: { x: 0.5, y: 0.5 }, at: 12, session: "sess-1", versionId: "pv_demo0001" } } }),
    baseCard("c4", { telemetry: { versionId: "pv_demo0001" } }),
  ];
  const marks = readTryMarks(cards, "demo");
  const bookmarks = readTryMarkBookmarks(cards, "demo");

  const arrived = describeMarkReturn(marks[0], resolveTryMarkTarget(marks[0], bookmarks.c1), { here: { place: "/#boss", scroll: [0, 640] }, canNavigateFrame: true });
  assert.equal(arrived.status, "arrived");
  assert.equal(arrived.badgeText, "Back where you made mark 1");

  const needsReload = describeMarkReturn(marks[0], resolveTryMarkTarget(marks[0], bookmarks.c1), { here: null, canNavigateFrame: true });
  assert.equal(needsReload.status, "needs-reload");
  assert.equal(needsReload.canExplicitReload, true);
  assert.match(needsReload.detailText, /not opened automatically/i);
  assert.match(needsReload.detailText, /reloads the build and loses unsaved state/i);

  const reloaded = describeMarkReturn(marks[0], resolveTryMarkTarget(marks[0], bookmarks.c1), { here: null, canNavigateFrame: true, reloadedToTarget: true });
  assert.equal(reloaded.status, "unconfirmed-navigation");
  assert.equal(reloaded.canExplicitReload, true);
  assert.match(reloaded.detailText, /reloaded at saved path/i);
  assert.match(reloaded.detailText, /scroll position unavailable/i);

  const blocked = describeMarkReturn(marks[0], resolveTryMarkTarget(marks[0], bookmarks.c1), { here: null, canNavigateFrame: false });
  assert.equal(blocked.status, "unconfirmed-navigation");
  assert.equal(blocked.canExplicitReload, false);
  assert.match(blocked.detailText, /cannot be opened/i);

  const bm = describeMarkReturn(marks[1], resolveTryMarkTarget(marks[1], bookmarks.c2), { here: { place: "/", scroll: [0, 0] }, canNavigateFrame: true });
  assert.equal(bm.status, "navigating");
  assert.equal(bm.badgeText, "Bookmark for mark 2: /#vault");

  const bmNeedsReload = describeMarkReturn(marks[1], resolveTryMarkTarget(marks[1], bookmarks.c2), { here: null, canNavigateFrame: true });
  assert.equal(bmNeedsReload.status, "needs-reload");
  assert.equal(bmNeedsReload.canExplicitReload, true);
  assert.match(bmNeedsReload.detailText, /reloads the build and loses unsaved state/i);

  const bmReloaded = describeMarkReturn(marks[1], resolveTryMarkTarget(marks[1], bookmarks.c2), { here: null, canNavigateFrame: true, reloadedToTarget: true });
  assert.equal(bmReloaded.status, "unconfirmed-navigation");
  assert.equal(bmReloaded.canExplicitReload, true);
  assert.match(bmReloaded.detailText, /reloaded at bookmark/i);

  const missingSpot = describeMarkReturn(marks[2], resolveTryMarkTarget(marks[2], bookmarks.c3), { here: null, canNavigateFrame: true });
  assert.equal(missingSpot.missingFrame, true);
  assert.equal(missingSpot.badgeText, "Mark 3 was here. Play to it yourself");

  const missingNoSpot = describeMarkReturn(marks[3], resolveTryMarkTarget(marks[3], bookmarks.c4), { here: null, canNavigateFrame: true });
  assert.equal(missingNoSpot.missingFrame, true);
  assert.equal(missingNoSpot.badgeText, "Mark 4 has no spot");
});

test("new Try session return modules keep plain user-facing wording", () => {
  const logicSrc = readFileSync(new URL("../src/trySessionReturn.ts", import.meta.url), "utf8");
  const uiSrc = readFileSync(new URL("../src/TrySessionReturnBar.tsx", import.meta.url), "utf8");
  for (const [name, src] of [["trySessionReturn.ts", logicSrc], ["TrySessionReturnBar.tsx", uiSrc]]) {
    assert.doesNotMatch(src, /\b(relay|sandbox|sandboxed|Fixed|Fixing|Frozen|Replay)\b/i, `${name} contains banned wording`);
  }
});
