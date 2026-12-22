// Integration fixes after the desk-track-fixes merge: M4 (one track-mode decision) and ET clock text on the Timeline.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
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

test("header clock is US Eastern with the zone, in winter and summer time, with TZ unset, UTC and Asia/Tokyo", () => {
  // The formatter is zone-fixed, so the process zone must not matter: run the same check in children with each zone.
  const probe = `import { asOfLabel } from "./src/timelineBoardLayout.ts";
    console.log(JSON.stringify([asOfLabel(Date.parse("2026-12-21T23:40:00Z")), asOfLabel(Date.parse("2026-07-21T22:40:00Z")), asOfLabel(null)]));`;
  for (const tz of [undefined, "UTC", "Asia/Tokyo"]) {
    const env = { ...process.env };
    if (tz === undefined) delete env.TZ; else env.TZ = tz;
    const out = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { cwd: new URL("..", import.meta.url), env, encoding: "utf8" });
    assert.equal(out.status, 0, `${tz ?? "unset"}: ${out.stderr}`);
    assert.deepEqual(JSON.parse(out.stdout), [" · as of 6:40 PM ET", " · as of 6:40 PM ET", ""], `TZ=${tz ?? "unset"}`);
  }
});
