import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createCrunchToggle,
  laneCrunchChanges,
  vibeModeChanges,
  CRUNCH_ON_MESSAGE,
  LANE_CRUNCH_ON_MESSAGE,
  CRUNCH_OFF_MESSAGE,
} from "../server/crunch-toggle.mjs";

const tmpDirs = [];
test.after(() => {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

// C2 (PLAN_CRUNCH_MODE): live wake on a per-Squad vibeMode toggle. No clock is injected: dedupe is by the vibeMode diff
// (prev vs next teams), not by time, so a fake clock would be inert.

const ag = (id, role, team, lane, extra = {}) => ({ id, status: "idle", labels: { role, team, lane }, ...extra });

function setup(over = {}) {
  const sent = [];
  const logs = [];
  const toggle = createCrunchToggle({
    listAgents: async () => over.agents ?? [],
    send: async (id, text, opts) => {
      sent.push({ id, text, steerOnly: opts?.steerOnly === true });
      return over.sendResult ? over.sendResult(id, text, opts) : {};
    },
    asleepTeams: () => new Set(over.asleep ?? []),
    openWork: over.openWork ?? (async () => over.work ?? ["unit-1: open work"]),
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

test("ON->OFF skips idle Buddy/Lead (logs skipped=idle) and steers busy ones without fallback", async () => {
  const s = setup({
    agents: [ag("L", "lead", "vs", "bug"), ag("B", "brainstorm", "vs", "bug", { status: "running" })],
  });
  await s.toggle.onTeamsSave([{ id: "vs", vibeMode: true }], [{ id: "vs", vibeMode: false }]);
  assert.deepEqual(s.sent, [{ id: "B", text: CRUNCH_OFF_MESSAGE, steerOnly: true }]);
  assert.deepEqual(s.logs, [
    "crunch-off team=vs lane=bug agent=L role=lead skipped=idle",
    "crunch-off team=vs lane=bug agent=B role=brainstorm steer",
  ]);
});

test("ON->OFF busy steer dropped (delivered:false) does NOT fall back to a normal prompt", async () => {
  const calls = [];
  const logs = [];
  const toggle = createCrunchToggle({
    listAgents: async () => [ag("B", "brainstorm", "vs", "bug", { status: "running" })],
    send: async (id, text, o) => {
      calls.push({ id, text, steerOnly: o?.steerOnly === true });
      return { delivered: false };
    },
    asleepTeams: () => new Set(),
    openWork: async () => ["unit-1: open"],
    log: (e) => logs.push(e.text),
  });
  await toggle.onTeamsSave([{ id: "vs", vibeMode: true }], [{ id: "vs", vibeMode: false }]);
  assert.deepEqual(calls, [{ id: "B", text: CRUNCH_OFF_MESSAGE, steerOnly: true }]);
  assert.deepEqual(logs, ["crunch-off team=vs lane=bug agent=B role=brainstorm skipped=idle"]);
});

test("OFF->ON idle wakes only lanes with open work; idle without open work logs skipped=no-open-work; busy still steers", async () => {
  const s = setup({
    agents: [
      ag("OL", "lead", "vs", "open-lane"),
      ag("OB", "brainstorm", "vs", "open-lane"),
      ag("EL", "lead", "vs", "empty-lane"),
      ag("EB", "brainstorm", "vs", "empty-lane"),
      ag("EBZ", "lead", "vs", "empty-busy", { status: "running" }),
    ],
    openWork: async (_teamId, laneId) => (laneId === "open-lane" ? ["idea-1463 trim wakes"] : []),
  });
  await s.toggle.onTeamsSave([{ id: "vs", vibeMode: false }], [{ id: "vs", vibeMode: true }]);
  assert.deepEqual(s.sent.map((x) => [x.id, x.steerOnly]), [
    ["OL", false],
    ["OB", false],
    ["EBZ", true],
  ]);
  assert.deepEqual(s.logs, [
    "crunch-on team=vs lane=open-lane agent=OL role=lead",
    "crunch-on team=vs lane=open-lane agent=OB role=brainstorm",
    "crunch-on team=vs lane=empty-lane agent=EL role=lead skipped=no-open-work",
    "crunch-on team=vs lane=empty-lane agent=EB role=brainstorm skipped=no-open-work",
    "crunch-on team=vs lane=empty-busy agent=EBZ role=lead steer",
  ]);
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
    openWork: async () => ["unit-1"],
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

test("a dropped steer (delivered:false) on ON falls back to a normal prompt iff the lane has open work", async () => {
  const runCase = async (work) => {
    const calls = [];
    const logs = [];
    const toggle = createCrunchToggle({
      listAgents: async () => [ag("A", "lead", "vs", "x", { status: "running" })],
      send: async (_id, _text, o) => {
        calls.push(o?.steerOnly === true);
        return o?.steerOnly ? { delivered: false } : {};
      },
      asleepTeams: () => new Set(),
      openWork: async () => work,
      log: (e) => logs.push(e.text),
    });
    await toggle.onTeamsSave([{ id: "vs" }], [{ id: "vs", vibeMode: true }]);
    return { calls, logs };
  };
  const withWork = await runCase(["unit-1"]);
  assert.deepEqual(withWork.calls, [true, false]);
  assert.deepEqual(withWork.logs, ["crunch-on team=vs lane=x agent=A role=lead fallback"]);

  const noWork = await runCase([]);
  assert.deepEqual(noWork.calls, [true]);
  assert.deepEqual(noWork.logs, ["crunch-on team=vs lane=x agent=A role=lead skipped=no-open-work"]);
});

test("hub Buddy is skipped on ON and OFF; team Buddy, team Lead and hub Lead follow open-work and OFF rules (O1)", async () => {
  const agents = [
    ag("HB", "brainstorm", "vs", "vibesquad", { status: "running" }), // even busy hub Buddy stays skipped=hub-buddy
    ag("HL", "lead", "vs", "vibesquad"),
    ag("TB", "brainstorm", "vs", "bug"),
    ag("TL", "lead", "vs", "bug", { status: "running" }),
  ];
  const mk = (vibeMode) => [{ id: "vs", vibeMode, lanes: [{ id: "vibesquad", hub: true }, { id: "bug" }] }];

  const onS = setup({ agents });
  await onS.toggle.onTeamsSave(mk(false), mk(true));
  assert.deepEqual(onS.sent.map((x) => [x.id, x.steerOnly]), [["HL", false], ["TB", false], ["TL", true]]);
  assert.ok(onS.logs.includes("crunch-on team=vs lane=vibesquad agent=HB role=brainstorm skipped=hub-buddy"), onS.logs.join("\n"));
  assert.equal(onS.logs.length, 4);

  const offS = setup({ agents });
  await offS.toggle.onTeamsSave(mk(true), mk(false));
  assert.deepEqual(offS.sent, [{ id: "TL", text: CRUNCH_OFF_MESSAGE, steerOnly: true }]);
  assert.ok(offS.logs.includes("crunch-off team=vs lane=vibesquad agent=HB role=brainstorm skipped=hub-buddy"), offS.logs.join("\n"));
  assert.ok(offS.logs.includes("crunch-off team=vs lane=vibesquad agent=HL role=lead skipped=idle"), offS.logs.join("\n"));
  assert.ok(offS.logs.includes("crunch-off team=vs lane=bug agent=TB role=brainstorm skipped=idle"), offS.logs.join("\n"));
  assert.ok(offS.logs.includes("crunch-off team=vs lane=bug agent=TL role=lead steer"), offS.logs.join("\n"));
  assert.equal(offS.logs.length, 4);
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
    openWork: async () => ["unit-1"],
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

  const offRun = setup({
    agents: [
      ag("BL", "lead", "vs", "bug", { status: "running" }), // inherits, busy -> steer
      ag("BB", "brainstorm", "vs", "bug"), // inherits, idle -> skipped=idle
      ag("AL", "lead", "vs", "art", { status: "running" }), // explicit crunch: true -> untouched
      ag("UL", "lead", "vs", "ui", { status: "running" }), // explicit crunch: false -> untouched
    ],
  });
  await offRun.toggle.onTeamsSave(mk(true), mk(false));
  assert.deepEqual(offRun.sent, [{ id: "BL", text: CRUNCH_OFF_MESSAGE, steerOnly: true }]);
  assert.deepEqual(offRun.logs, [
    "crunch-off team=vs lane=bug agent=BL role=lead steer",
    "crunch-off team=vs lane=bug agent=BB role=brainstorm skipped=idle",
  ]);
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

  // Flipping @bug back off (crunch: true -> undefined while Squad off) steers busy BL only and skips idle BB
  await s.toggle.onTeamsSave(bugOn, off);
  assert.equal(s.sent.length, 3);
  assert.deepEqual(s.sent[2], { id: "BL", text: CRUNCH_OFF_MESSAGE, steerOnly: true });
  assert.ok(s.logs.includes("crunch-off team=vs lane=bug agent=BB role=brainstorm skipped=idle"), s.logs.join("\n"));
  assert.ok(s.logs.includes("crunch-off team=vs lane=bug agent=BL role=lead steer"), s.logs.join("\n"));

  // Per-lane flip ON with NO open work: idle BB is skipped=no-open-work, busy BL still gets LANE_CRUNCH_ON_MESSAGE steer
  const emptyLane = setup({ agents, work: [] });
  await emptyLane.toggle.onTeamsSave(off, bugOn);
  assert.deepEqual(emptyLane.sent, [{ id: "BL", text: LANE_CRUNCH_ON_MESSAGE, steerOnly: true }]);
  assert.deepEqual(emptyLane.logs, [
    "crunch-on team=vs lane=bug agent=BB role=brainstorm skipped=no-open-work",
    "crunch-on team=vs lane=bug agent=BL role=lead steer",
  ]);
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

test("default openWork wires laneOpenWork via rootDir + baseHome (and resolves lane aliases)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ct-root-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ct-home-"));
  tmpDirs.push(root, home);
  fs.mkdirSync(path.join(root, "docs", "lanes", "bug-chaser"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "docs", "lanes", "bug-chaser", "TASKS.json"),
    JSON.stringify({ units: [{ id: "bug-1463", status: "todo", goal: "trim crunch wakes" }] }),
  );
  fs.writeFileSync(
    path.join(home, "inbox.json"),
    JSON.stringify([
      // explicitly parked card in @art does NOT count as open work
      { id: "idea-99", title: "parked", teamId: "vs", laneId: "art", status: "parked", parkedAt: "2026-12-01T00:00:00.000Z" },
    ]),
  );
  const teamsFile = path.join(root, "teams.json");
  const mk = (vibeMode) => ({
    teams: [{ id: "vs", vibeMode, lanes: [{ id: "bug-chaser", aliases: ["bug"] }, { id: "art" }] }],
  });
  fs.writeFileSync(teamsFile, JSON.stringify(mk(true)));

  const sent = [];
  const logs = [];
  const toggle = createCrunchToggle({
    rootDir: root,
    baseHome: home,
    asleepTeams: () => new Set(),
    listAgents: async () => [
      ag("BL", "lead", "vs", "bug"), // labeled by alias "bug" -> resolves to canonical "bug-chaser" TASKS.json
      ag("AL", "lead", "vs", "art"), // only an explicitly parked card -> no open work
    ],
    send: async (id, text, opts) => sent.push({ id, text, steerOnly: opts?.steerOnly === true }),
    log: (e) => logs.push(e.text),
  });

  await toggle.onTeamsSave(mk(false).teams, mk(true).teams);
  assert.deepEqual(sent.map((x) => x.id), ["BL"]);
  assert.deepEqual(logs, [
    "crunch-on team=vs lane=bug agent=BL role=lead",
    "crunch-on team=vs lane=art agent=AL role=lead skipped=no-open-work",
  ]);
});

test("openWork is cached once per lane per save, skipped on OFF and busy steers, and a throwing openWork does not stop other lanes", async () => {
  const workCalls = [];
  const s = setup({
    agents: [
      ag("BL", "lead", "vs", "bug"),
      ag("BB", "brainstorm", "vs", "bug"),
      ag("AL", "lead", "vs", "art", { status: "running" }),
    ],
    openWork: async (teamId, laneId) => {
      workCalls.push(`${teamId}/${laneId}`);
      return ["unit-1"];
    },
  });
  await s.toggle.onTeamsSave([{ id: "vs", vibeMode: false }], [{ id: "vs", vibeMode: true }]);
  assert.deepEqual(workCalls, ["vs/bug"], "Buddy + Lead share one openWork read; busy @art did not read openWork");
  await s.toggle.onTeamsSave([{ id: "vs", vibeMode: true }], [{ id: "vs", vibeMode: false }]);
  assert.deepEqual(workCalls, ["vs/bug"], "Crunch OFF does not call openWork");

  // Throwing openWork on one lane still wakes the other lane
  const sent2 = [];
  const toggle2 = createCrunchToggle({
    listAgents: async () => [ag("XL", "lead", "vs", "boom"), ag("YL", "lead", "vs", "ok")],
    send: async (id) => sent2.push(id),
    asleepTeams: () => new Set(),
    openWork: async (_t, laneId) => {
      if (laneId === "boom") throw new Error("disk error");
      return ["unit-2"];
    },
    log: () => {},
  });
  await assert.doesNotReject(toggle2.onTeamsSave([{ id: "vs", vibeMode: false }], [{ id: "vs", vibeMode: true }]));
  assert.deepEqual(sent2, ["YL"]);
});
