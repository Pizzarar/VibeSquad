// Integration fixes after the desk-track-fixes merge: M4 (one track-mode decision) and ET clock text on the Timeline.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { trackMode } from "../src/shellV2Logic.ts";
import { asOfLabel } from "../src/timelineBoardLayout.ts";

test("M4: an authorized Promise as the only slot is scheduled work for the track AND the Selected card derivation", () => {
  const status = { projects: {}, work: [], promises: [{ project: "Studio", lane: "art", proposalId: "p1", title: "Logo", workIds: [] }] };
  assert.equal(trackMode(status, "studio", []).hasScheduledWork, true);
  // BoringAde must take its liveTrack input from that same decision, not from the raw scheduler rows.
  const src = readFileSync(new URL("../src/BoringAde.tsx", import.meta.url), "utf8");
  assert.match(src, /hasScheduledWork = trackMode\(/);
  assert.doesNotMatch(src, /schedulerFeed\.status\?\.work\.some\(/);
});

test("header clock is US Eastern with the zone, in winter and summer time, whatever the machine zone", () => {
  assert.equal(process.env.TZ, "UTC", "run under TZ=UTC");
  assert.equal(asOfLabel(Date.parse("2026-12-21T23:40:00Z")), " · as of 6:40 PM ET"); // EST
  assert.equal(asOfLabel(Date.parse("2026-07-21T22:40:00Z")), " · as of 6:40 PM ET"); // EDT
  assert.equal(asOfLabel(null), "");
});
