import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createIdleLaneKick, IDLE_KICK_MIN } from "../server/idle-lane-kick.mjs";

const blocked = (goal, reason) => ({ id: "waiting-tip", status: "blocked", goal, reason });
const nextCard = { id: "idea-4404", title: "Fix independent bug", teamId: "vs", laneId: "bug", status: "parked" };
const lead = { id: "L", status: "idle", labels: { role: "lead", team: "vs", lane: "bug" } };

function setup() {
  const home = mkdtempSync(join(tmpdir(), "idle-await-land-"));
  const teams = [{ id: "vs", paths: [home], lanes: [{ id: "vs", hub: true }, { id: "bug" }, { id: "art" }] }];
  const write = (file, value) => {
    const path = join(home, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  };
  write("teams.json", { teams });
  const agents = [structuredClone(lead)];
  const sent = [];
  let now = Date.parse("2026-12-30T11:00:00Z");
  const start = () => createIdleLaneKick({
    rootDir: home, baseHome: home, teams: () => teams, env: { VS_QUIET_HOURS: "off" },
    listAgents: async () => agents, now: () => now, workTtlMs: 0,
    stateFile: join(home, "runner", "idle-nudges.json"),
    send: async (id, text) => { sent.push({ id, text }); }, log: () => {},
  });
  let kick = start();
  return {
    agents, sent, write, restart: () => { kick = start(); },
    tick: (minutes = 0) => { now += minutes * 60_000; return kick.tick(); },
    tasks: (units, lane = "bug") => write(`docs/lanes/${lane}/TASKS.json`, { units }),
    cards: (...cards) => write("inbox.json", cards),
    hold: (lane, text) => write(`logs/vs--${lane}.jsonl`, { type: "needs-you", text, ts: new Date(now).toISOString() }),
  };
}

async function idle(s) {
  await s.tick();
  await s.tick(IDLE_KICK_MIN);
}

test("an await-land lane gets one nudge even if its lead replies or its next card changes", async () => {
  const s = setup();
  s.tasks([blocked("Sent Hub abc123, await land"), { id: "finished", status: "done" }]);
  s.cards(nextCard);
  await idle(s);
  assert.equal(s.sent[0]?.id, "L");
  assert.match(s.sent[0].text, /waiting on the Hub.*start the next independent reversible slice: idea-4404/i);
  s.agents[0].status = "running";
  await s.tick(1);
  s.agents[0].status = "idle";
  s.cards({ ...nextCard, id: "idea-4405" });
  await s.tick(1);
  await s.tick(IDLE_KICK_MIN + 1);
  s.restart();
  await s.tick(1);
  assert.equal(s.sent.length, 1);

  s.tasks([]);
  s.cards();
  await s.tick(IDLE_KICK_MIN);
  s.tasks([{ ...blocked("WAIT Hub push"), id: "another-tip" }]);
  s.cards(nextCard);
  await s.tick(1);
  assert.equal(s.sent.length, 2);
});

test("an unassigned Squad card can fill an await-land stretch", async () => {
  const s = setup();
  s.tasks([blocked("Review passed", "Awaiting land by Hub")]);
  s.cards({ ...nextCard, laneId: "_unassigned" });
  await idle(s);
  assert.match(s.sent[0]?.text ?? "", /waiting on the Hub.*idea-4404/);
});

test("an independent todo in another lane can fill an await-land stretch", async () => {
  const s = setup();
  s.tasks([blocked("WAIT Hub push")]);
  s.tasks([{ id: "next-todo", status: "todo", goal: "Independent cleanup" }], "art");
  await idle(s);
  assert.match(s.sent[0]?.text ?? "", /waiting on the Hub.*next-todo: Independent cleanup/);
});

for (const [name, arrange] of [
  ["parked blocked unit", s => s.tasks([blocked("Awaiting land by Hub", "PARKED after review")])],
  ["escalated blocked unit", s => s.tasks([blocked("ESCALATED to owner", "WAIT Hub push")])],
  ["owner-held blocked unit", s => s.tasks([blocked("Owner-held. Awaiting land.")])],
  ["mixed blockers", s => s.tasks([blocked("WAIT Hub push"), { ...blocked("Waiting for tests"), id: "tests" }])],
  ["completed handoff mentioned in history", s => s.tasks([blocked("Hub merged the branch, awaiting restart")])],
  ["live worker", s => s.agents.push({ id: "W", status: "running", labels: { role: "worker", team: "vs", lane: "bug" } })],
  ["owned armed watch", s => s.write("watches.json", { sets: [{ owner: "L", items: [{ kind: "merge", state: "waiting" }] }] })],
  ["Squad paused", s => s.write("studio-scheduler/state.json", {
    projects: { vs: { held: true } }, work: {}, slots: [], events: [], opLog: {}, opOrder: [], pending: {}, waves: {},
  })],
  ["Squad direction excludes the card", s => s.write("teams.json", { teams: [{
    id: "vs", lanes: [{ id: "vs", hub: true }, { id: "bug" }], direction: { autonomy: "health" },
  }] })],
  ["owner question on waiting lane", s => s.hold("bug", "Should we proceed?")],
  ["owner question names the todo", s => {
    s.cards();
    s.tasks([{ id: "next-todo", status: "todo", goal: "Independent cleanup" }], "art");
    s.hold("art", "Should we do next-todo?");
  }],
  ["explicitly parked card", s => s.cards({ ...nextCard, parkedAt: "2026-12-30T11:00:00Z" })],
  ["no independent work", s => s.cards()],
]) {
  test(`no await-land nudge with ${name}`, async () => {
    const s = setup();
    s.tasks([blocked("WAIT Hub push")]);
    s.cards({ ...nextCard, laneId: "_unassigned" });
    arrange(s);
    await idle(s);
    assert.deepEqual(s.sent, []);
  });
}
