import assert from "node:assert/strict";
import test from "node:test";
import { effectiveCrunch, findCrunchLane, laneCrunchFlag } from "../server/crunch-pure.mjs";

test("effectiveCrunch: 3x2 table (lane unset/on/off x Squad off/on) + absent vibeMode", () => {
  const mk = (vibeMode, crunch) => ({
    id: "vs",
    ...(vibeMode === undefined ? {} : { vibeMode }),
    lanes: [{ id: "bug", ...(crunch === undefined ? {} : { crunch }) }, { id: "art" }],
  });

  // Lane unset -> inherits Squad vibeMode === true
  assert.equal(effectiveCrunch(mk(undefined, undefined), "bug"), false);
  assert.equal(effectiveCrunch(mk(false, undefined), "bug"), false);
  assert.equal(effectiveCrunch(mk(true, undefined), "bug"), true);

  // Lane explicit on -> true regardless of Squad
  assert.equal(effectiveCrunch(mk(undefined, true), "bug"), true);
  assert.equal(effectiveCrunch(mk(false, true), "bug"), true);
  assert.equal(effectiveCrunch(mk(true, true), "bug"), true);

  // Lane explicit off -> false regardless of Squad (overrides Squad on)
  assert.equal(effectiveCrunch(mk(undefined, false), "bug"), false);
  assert.equal(effectiveCrunch(mk(false, false), "bug"), false);
  assert.equal(effectiveCrunch(mk(true, false), "bug"), false);
});

test("effectiveCrunch + laneCrunchFlag: unknown/empty lane inherits Squad; missing team = false", () => {
  const off = { id: "vs", vibeMode: false, lanes: [{ id: "bug", crunch: true }] };
  const on = { id: "vs", vibeMode: true, lanes: [{ id: "bug", crunch: false }] };

  for (const unknown of ["unknown", "", undefined, null]) {
    assert.equal(laneCrunchFlag(off, unknown), undefined);
    assert.equal(laneCrunchFlag(on, unknown), undefined);
    assert.equal(effectiveCrunch(off, unknown), false);
    assert.equal(effectiveCrunch(on, unknown), true);
  }
  assert.equal(effectiveCrunch(undefined, "bug"), false);
  assert.equal(effectiveCrunch(null, "bug"), false);
  assert.equal(laneCrunchFlag(undefined, "bug"), undefined);
});

test("findCrunchLane + effectiveCrunch: case-insensitive id, @handle, aliases, live beats removed", () => {
  const team = {
    id: "vs",
    vibeMode: false,
    lanes: [
      { id: "bug-old", aliases: ["bug"], crunch: false, state: "removed" },
      { id: "bug-chaser", aliases: ["bug"], crunch: true },
    ],
  };
  assert.equal(findCrunchLane(team, "BUG-CHASER")?.id, "bug-chaser");
  assert.equal(findCrunchLane(team, "@bug")?.id, "bug-chaser");
  assert.equal(effectiveCrunch(team, "BUG-CHASER"), true);
  assert.equal(effectiveCrunch(team, "bug"), true);
  assert.equal(effectiveCrunch(team, "@bug"), true);
  assert.equal(laneCrunchFlag(team, "bug"), true);

  // Malformed non-boolean crunch falls back to Squad vibeMode
  const malformed = { id: "vs", vibeMode: true, lanes: [{ id: "x", crunch: "yes" }] };
  assert.equal(laneCrunchFlag(malformed, "x"), undefined);
  assert.equal(effectiveCrunch(malformed, "x"), true);
});
