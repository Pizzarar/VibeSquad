import test from "node:test";
import assert from "node:assert/strict";
import {
  createCrunchToggle,
  laneCrunchChanges,
  vibeModeChanges,
  CRUNCH_ON_MESSAGE,
  LANE_CRUNCH_ON_MESSAGE,
  CRUNCH_OFF_MESSAGE,
} from "../server/crunch-toggle.mjs";

// C2 (PLAN_CRUNCH_MODE): live wake on a per-Squad vibeMode toggle. No clock is injected: dedupe is by the vibeMode diff
// (prev vs next teams), not by time, so a fake clock would be inert.

const ag = (id, role, team, lane, extra = {}) => ({ id, status: "idle", labels: { role, team, lane }, ...extra });

function setup(over = {}) {
  const sent = [];
  const logs = [];
  const toggle = createCrunchToggle({
    listAgents: async () => over.agents ?? [],
    send: async (id, text, opts) => sent.push({ id, text, steerOnly: opts?.steerOnly === true }),
    asleepTeams: () => new Set(over.asleep ?? []),
    log: (e) => logs.push(e.text),
  });
  return { toggle, sent, logs };
}

test("vibeModeChanges: only flipped Squads, keyed case-insensitively, absent teams ignored", () => {
  assert.deepEqual(vibeModeChanges([], []), []);
  assert.deepEqual(
    vibeModeChanges(
      [{ id: "vs", vibeMode: false }, { id: "efi", vibeMode: true }],
      [{ id: "VS", vibeMode: true }, { id: "efi", vibeMode: true }],
    ),
    [{ teamId: "VS", from: false, to: true }],
  );
  // a team only in prev (removed) and one only in next (new, off) are not flips
  assert.deepEqual(
    vibeModeChanges(
      [{ id: "gone", vibeMode: true }],
      [{ id: "fresh", vibeMode: false }],
    ),
    [],
  );
});

test("OFF->ON messages each live Buddy/Lead once; busy = steer; workers/digest/archived/other Squad get nothing", async () => {
  const s = setup({
    agents: [
      ag("L", "lead", "vs", "bug"),
      ag("B", "buddy", "vs", "bug"),
      ag("L2", "lead", "vs", "art", { status: "running" }), // busy -> steer
      ag("W", "worker", "vs", "bug"),
      ag("D", "digest", "vs", "bug"),
      ag("AR", "lead", "vs", "bug", { archivedAt: 123 }), // not live
      ag("OL", "lead", "other", "bug"), // other Squad, unchanged
    ],
  });
  await s.toggle.onTeamsSave(
    [{ id: "vs", vibeMode: false }, { id: "other", vibeMode: false }],
    [{ id: "vs", vibeMode: true }, { id: "other", vibeMode: false }],
  );
  assert.deepEqual(s.sent.map((x) => x.id), ["L", "B", "L2"]);
  assert.equal(s.sent.find((x) => x.id === "L").steerOnly, false);
  assert.equal(s.sent.find((x) => x.id === "B").steerOnly, false);
  assert.equal(s.sent.find((x) => x.id === "L2").steerOnly, true);
  for (const x of s.sent) {
    assert.match(x.text, /Crunch mode is ON/);
    assert.match(x.text, /Pick your lean and go/);
  }
  assert.equal(s.logs.length, 3); // one line per message sent
});

test("ON->OFF sends the OFF text to each live Buddy/Lead; busy = steer", async () => {
  const s = setup({
    agents: [ag("L", "lead", "vs", "bug"), ag("B", "brainstorm", "vs", "bug", { status: "running" })],
  });
  await s.toggle.onTeamsSave([{ id: "vs", vibeMode: true }], [{ id: "vs", vibeMode: false }]);
  assert.deepEqual(s.sent.map((x) => x.id), ["L", "B"]);
  for (const x of s.sent) assert.equal(x.text, CRUNCH_OFF_MESSAGE);
  assert.equal(s.sent.find((x) => x.id === "B").steerOnly, true);
  assert.equal(s.sent.find((x) => x.id === "L").steerOnly, false);
});

test("unchanged saves send nothing", async () => {
  const s = setup({ agents: [ag("L", "lead", "vs", "bug")] });
  await s.toggle.onTeamsSave([{ id: "vs", vibeMode: true }], [{ id: "vs", vibeMode: true }]);
  assert.equal(s.sent.length, 0);
  assert.equal(s.logs.length, 0);
});

test("an asleep Squad gets nothing even on a change", async () => {
  const s = setup({ agents: [ag("AL", "lead", "zzz", "bug")], asleep: ["zzz"] });
  await s.toggle.onTeamsSave([{ id: "zzz", vibeMode: false }], [{ id: "zzz", vibeMode: true }]);
  assert.equal(s.sent.length, 0);
  assert.equal(s.logs.length, 0);
});

test("repeated saves with no change send nothing (one ON, then no-op)", async () => {
  const s = setup({ agents: [ag("L", "lead", "vs", "bug")] });
  const off = [{ id: "vs", vibeMode: false }];
  const on = [{ id: "vs", vibeMode: true }];
  await s.toggle.onTeamsSave(off, on);
  assert.equal(s.sent.length, 1);
  await s.toggle.onTeamsSave(on, on); // no change
  assert.equal(s.sent.length, 1);
  assert.equal(s.logs.length, 1);
});

test("CRUNCH_ON_MESSAGE contains the rule text plus the go line", () => {
  assert.match(CRUNCH_ON_MESSAGE, /until the lane has a tryable build/);
  assert.match(CRUNCH_ON_MESSAGE, /Crunch skips asking, not checking/);
  assert.ok(CRUNCH_ON_MESSAGE.endsWith("Pick your lean and go"));
});

test("a send() that throws does not stop the remaining members or other Squads", async () => {
  const sent = [];
  const toggle = createCrunchToggle({
    listAgents: async () => [ag("A", "lead", "vs", "x"), ag("B", "brainstorm", "vs", "x"), ag("C", "lead", "efi", "y")],
    send: async (id) => {
      sent.push(id);
      if (id === "A") throw new Error("dead session");
    },
    asleepTeams: () => new Set(),
    log: () => {},
  });
  await toggle.onTeamsSave([{ id: "vs" }, { id: "efi" }], [{ id: "vs", vibeMode: true }, { id: "efi", vibeMode: true }]);
  assert.deepEqual(sent.sort(), ["A", "B", "C"]);
});

test("a listAgents() that throws does not reject onTeamsSave", async () => {
  const toggle = createCrunchToggle({
    listAgents: async () => { throw new Error("runner down"); },
    asleepTeams: () => new Set(),
    log: () => {},
  });
  await assert.doesNotReject(toggle.onTeamsSave([{ id: "vs" }], [{ id: "vs", vibeMode: true }]));
});

test("a dropped steer (delivered:false) falls back to a normal prompt", async () => {
  const calls = [];
  const toggle = createCrunchToggle({
    listAgents: async () => [ag("A", "lead", "vs", "x", { status: "running" })],
    send: async (id, text, o) => { calls.push(o?.steerOnly === true); return o?.steerOnly ? { delivered: false } : {}; },
    asleepTeams: () => new Set(),
    log: () => {},
  });
  await toggle.onTeamsSave([{ id: "vs" }], [{ id: "vs", vibeMode: true }]);
  assert.deepEqual(calls, [true, false]);
});

test("hub Buddy is skipped on ON and OFF; team Buddy, team Lead and hub Lead still wake (O1)", async () => {
  const agents = [
    ag("HB", "brainstorm", "vs", "vibesquad"),
    ag("HL", "lead", "vs", "vibesquad"),
    ag("TB", "brainstorm", "vs", "bug"),
    ag("TL", "lead", "vs", "bug"),
  ];
  const mk = (vibeMode) => [{ id: "vs", vibeMode, lanes: [{ id: "vibesquad", hub: true }, { id: "bug" }] }];
  for (const [prev, next, tag] of [[false, true, "on"], [true, false, "off"]]) {
    const s = setup({ agents });
    await s.toggle.onTeamsSave(mk(prev), mk(next));
    assert.deepEqual(s.sent.map((x) => x.id).sort(), ["HL", "TB", "TL"]);
    assert.ok(s.logs.includes(`crunch-${tag} team=vs lane=vibesquad agent=HB role=brainstorm skipped=hub-buddy`), s.logs.join("\n"));
    assert.equal(s.logs.length, 4);
  }
});

test("hub Buddy skipped by the fallback rule (no hub flag, lane id equals team id)", async () => {
  const s = setup({ agents: [ag("HB", "brainstorm", "vs", "vs"), ag("HL", "lead", "vs", "vs"), ag("TB", "brainstorm", "vs", "bug")] });
  await s.toggle.onTeamsSave([{ id: "vs", vibeMode: false, lanes: [{ id: "vs" }, { id: "bug" }] }], [{ id: "vs", vibeMode: true, lanes: [{ id: "vs" }, { id: "bug" }] }]);
  assert.deepEqual(s.sent.map((x) => x.id).sort(), ["HL", "TB"]);
  assert.ok(s.logs.some((l) => l.endsWith("agent=HB role=brainstorm skipped=hub-buddy")));
});

test("a throwing logger on the hub-buddy skip line does not stop the other members (O1 review)", async () => {
  const sent = [];
  const toggle = createCrunchToggle({
    listAgents: async () => [ag("HB", "brainstorm", "vs", "vibesquad"), ag("HL", "lead", "vs", "vibesquad"), ag("TB", "brainstorm", "vs", "bug")],
    send: async (id) => sent.push(id),
    asleepTeams: () => new Set(),
    log: (e) => { if (/skipped=hub-buddy/.test(e.text)) throw new Error("log boom"); },
  });
  const mk = (v) => [{ id: "vs", vibeMode: v, lanes: [{ id: "vibesquad", hub: true }, { id: "bug" }] }];
  await toggle.onTeamsSave(mk(false), mk(true));
  assert.deepEqual(sent.sort(), ["HL", "TB"]);
});

test("laneCrunchChanges: diffs effective crunch per lane; Squad flip skips explicit lanes", () => {
  const prev = [{ id: "vs", vibeMode: false, lanes: [{ id: "bug" }, { id: "art", crunch: true }, { id: "ui", crunch: false }] }];
  const next = [{ id: "vs", vibeMode: true, lanes: [{ id: "bug" }, { id: "art", crunch: true }, { id: "ui", crunch: false }] }];
  assert.deepEqual(laneCrunchChanges(prev, next), [
    { teamId: "vs", laneId: "bug", from: false, to: true, fromLane: false },
  ]);

  // Single lane flip with Squad off -> fromLane: true
  assert.deepEqual(
    laneCrunchChanges(
      [{ id: "vs", vibeMode: false, lanes: [{ id: "bug" }, { id: "art" }] }],
      [{ id: "vs", vibeMode: false, lanes: [{ id: "bug", crunch: true }, { id: "art" }] }],
    ),
    [{ teamId: "vs", laneId: "bug", from: false, to: true, fromLane: true }],
  );
});

test("Squad flip skips explicit-ON and explicit-OFF lanes on both OFF->ON and ON->OFF", async () => {
  const agents = [
    ag("BL", "lead", "vs", "bug"), // inherits
    ag("BB", "brainstorm", "vs", "bug"), // inherits
    ag("AL", "lead", "vs", "art"), // explicit crunch: true
    ag("UL", "lead", "vs", "ui"), // explicit crunch: false
  ];
  const mk = (vibeMode) => [
    {
      id: "vs",
      vibeMode,
      lanes: [{ id: "bug" }, { id: "art", crunch: true }, { id: "ui", crunch: false }],
    },
  ];
  const onRun = setup({ agents });
  await onRun.toggle.onTeamsSave(mk(false), mk(true));
  assert.deepEqual(onRun.sent.map((x) => x.id).sort(), ["BB", "BL"]);
  for (const x of onRun.sent) assert.equal(x.text, CRUNCH_ON_MESSAGE);

  const offRun = setup({ agents });
  await offRun.toggle.onTeamsSave(mk(true), mk(false));
  assert.deepEqual(offRun.sent.map((x) => x.id).sort(), ["BB", "BL"]);
  for (const x of offRun.sent) assert.equal(x.text, CRUNCH_OFF_MESSAGE);
});

test("lane flip messages only that lane's Buddy and Lead with lane-scoped text; repeat save messages no one", async () => {
  const agents = [
    ag("HB", "brainstorm", "vs", "vibesquad"),
    ag("HL", "lead", "vs", "vibesquad"),
    ag("BB", "brainstorm", "vs", "bug"),
    ag("BL", "lead", "vs", "bug", { status: "running" }),
    ag("BW", "worker", "vs", "bug"),
    ag("AL", "lead", "vs", "art"),
  ];
  const off = [{ id: "vs", vibeMode: false, lanes: [{ id: "vibesquad", hub: true }, { id: "bug" }, { id: "art" }] }];
  const bugOn = [{ id: "vs", vibeMode: false, lanes: [{ id: "vibesquad", hub: true }, { id: "bug", crunch: true }, { id: "art" }] }];

  const s = setup({ agents });
  await s.toggle.onTeamsSave(off, bugOn);
  assert.deepEqual(s.sent.map((x) => x.id), ["BB", "BL"]);
  assert.equal(s.sent[0].steerOnly, false);
  assert.equal(s.sent[1].steerOnly, true);
  for (const x of s.sent) {
    assert.equal(x.text, LANE_CRUNCH_ON_MESSAGE);
    assert.match(x.text, /^Crunch mode is ON for this lane:/);
  }
  // Hub and @art did not change, so only BB and BL log lines are emitted (no hub-buddy skip noise for unchanged hub).
  assert.equal(s.logs.length, 2);

  // Repeat save with no effective change messages no one
  await s.toggle.onTeamsSave(bugOn, bugOn);
  assert.equal(s.sent.length, 2);
  assert.equal(s.logs.length, 2);

  // Setting crunch: true explicitly while Squad is already ON (effective stays true -> true) also messages no one
  const squadOnInherit = [{ id: "vs", vibeMode: true, lanes: [{ id: "vibesquad", hub: true }, { id: "bug" }] }];
  const squadOnExplicit = [{ id: "vs", vibeMode: true, lanes: [{ id: "vibesquad", hub: true }, { id: "bug", crunch: true }] }];
  await s.toggle.onTeamsSave(squadOnInherit, squadOnExplicit);
  assert.equal(s.sent.length, 2);

  // Flipping @bug back off (crunch: true -> undefined while Squad off) sends CRUNCH_OFF_MESSAGE only to @bug
  await s.toggle.onTeamsSave(bugOn, off);
  assert.equal(s.sent.length, 4);
  assert.deepEqual(s.sent.slice(2).map((x) => x.id), ["BB", "BL"]);
  for (const x of s.sent.slice(2)) assert.equal(x.text, CRUNCH_OFF_MESSAGE);
});

test("hub lane per-lane crunch flip still skips hub Buddy (skipped=hub-buddy) and wakes hub Lead", async () => {
  const agents = [
    ag("HB", "brainstorm", "vs", "vibesquad"),
    ag("HL", "lead", "vs", "vibesquad"),
    ag("BL", "lead", "vs", "bug"),
  ];
  const prev = [{ id: "vs", vibeMode: false, lanes: [{ id: "vibesquad", hub: true }, { id: "bug" }] }];
  const next = [{ id: "vs", vibeMode: false, lanes: [{ id: "vibesquad", hub: true, crunch: true }, { id: "bug" }] }];
  const s = setup({ agents });
  await s.toggle.onTeamsSave(prev, next);
  assert.deepEqual(s.sent.map((x) => x.id), ["HL"]);
  assert.equal(s.sent[0].text, LANE_CRUNCH_ON_MESSAGE);
  assert.ok(s.logs.includes("crunch-on team=vs lane=vibesquad agent=HB role=brainstorm skipped=hub-buddy"), s.logs.join("\n"));
  assert.equal(s.logs.length, 2);
});

test("asleep Squad gets nothing on a per-lane crunch flip too", async () => {
  let listed = 0;
  const toggle = createCrunchToggle({
    listAgents: async () => { listed++; return [ag("BL", "lead", "zzz", "bug")]; },
    asleepTeams: () => new Set(["zzz"]),
    log: () => { throw new Error("must not log"); },
  });
  await toggle.onTeamsSave(
    [{ id: "zzz", vibeMode: false, lanes: [{ id: "bug" }] }],
    [{ id: "zzz", vibeMode: false, lanes: [{ id: "bug", crunch: true }] }],
  );
  assert.equal(listed, 0);
});
