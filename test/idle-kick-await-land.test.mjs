import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createIdleLaneKick, IDLE_KICK_MIN } from "../server/idle-lane-kick.mjs";

const blocked = (goal, reason) => ({ id: "waiting-tip", status: "blocked", goal, reason });
const nextCard = { id: "idea-4404", title: "Fix independent bug", teamId: "vs", laneId: "bug", status: "accepted" };
const lead = { id: "L", status: "idle", labels: { role: "lead", team: "vs", lane: "bug" } };

function setup(overrides = {}) {
  const home = mkdtempSync(join(tmpdir(), "idle-await-land-"));
  const teams = [{ id: "vs", paths: [home], lanes: [{ id: "vs", hub: true }, { id: "bug" }, { id: "art" }] }];
  const write = (file, value) => {
    const path = join(home, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  };
  write("teams.json", { teams });
  const agents = [structuredClone(lead)];
  const sent = [];
  let now = Date.parse("2026-12-30T11:00:00Z");
  const start = () => createIdleLaneKick({
    rootDir: home, baseHome: home, teams: () => teams, env: { VS_QUIET_HOURS: "off" },
    listAgents: async () => agents, now: () => now, workTtlMs: 0,
    stateFile: join(home, "runner", "idle-nudges.json"),
    send: async (id, text) => { sent.push({ id, text }); }, log: () => {}, ...overrides,
  });
  let kick = start();
  return {
    agents, sent, teams, write, restart: () => { kick = start(); },
    deleteState: () => unlinkSync(join(home, "runner", "idle-nudges.json")),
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
  await idle(s);
  assert.equal(s.sent.length, 1);
  s.deleteState();
  s.restart();
  await idle(s);
  assert.equal(s.sent.length, 2);

  s.tasks([]);
  s.cards();
  await s.tick(IDLE_KICK_MIN);
  s.tasks([{ ...blocked("WAIT Hub push"), id: "another-tip" }]);
  s.cards(nextCard);
  await s.tick(1);
  assert.equal(s.sent.length, 3);
});

test("an unassigned Squad card can fill an await-land stretch", async () => {
  const s = setup();
  s.tasks([blocked("Awaiting land by Hub")]);
  s.cards({ ...nextCard, laneId: "_unassigned" });
  await idle(s);
  assert.match(s.sent[0]?.text ?? "", /waiting on the Hub.*idea-4404/);
});

test("an independent todo in another lane can fill an await-land stretch", async () => {
  const s = setup();
  s.tasks([blocked("WAIT Hub push")]);
  s.tasks([{ id: "next-todo", status: "todo", goal: "Independent cleanup" }], "art");
  await idle(s);
  assert.match(s.sent[0]?.text ?? "", /waiting on the Hub.*next-todo: Independent cleanup.*art/);
});

test("a waiting lane's own open brief plan block is a candidate", async () => {
  const s = setup();
  s.tasks([blocked("WAIT Hub push")]);
  s.write("docs/brainstorm/bug.md", "- B1 todo\n");
  await idle(s);
  assert.match(s.sent[0]?.text ?? "", /waiting on the Hub.*plan block B1/);
});

test("refreshes the waiting lane after candidate selection and before sending", async () => {
  const s = setup({ freshAgent: async () => {
    s.tasks([blocked("WAIT Hub push: HOLD")]);
    return lead;
  } });
  s.tasks([blocked("WAIT Hub push")]);
  s.cards(nextCard);
  await idle(s);
  assert.deepEqual(s.sent, []);
});

// Recorded bug-chaser TASKS goals, including a handoff without the words "await land".
for (const goal of [
  "Sent Hub 6cfa4985c (Bug1236 PASS 0/0/0, verdict PASS). Live-Needs none. Archive idea-4405 on land.",
  "Sent Hub e5fa5641f (Bug1242 Neon PASS 0/0/0). Await land, archive idea-4417.",
  "WAIT Hub push: fd973434c PASS 0/0/0 Bug1144 rn-81e1f1dc4f24, vs verdict PASS. Archive idea-4310 on land.",
]) {
  test(`nudges for recorded handoff: ${goal}`, async () => {
    const s = setup();
    s.tasks([blocked(goal)]);
    s.cards(nextCard);
    await idle(s);
    assert.match(s.sent[0]?.text ?? "", /waiting on the Hub/);
  });
}

for (const [name, arrange] of [
  ["parked blocked unit", s => s.tasks([blocked("Awaiting land by Hub", "PARKED after review")])],
  ["escalated blocked unit", s => s.tasks([blocked("ESCALATED to owner", "WAIT Hub push")])],
  ["owner-held blocked unit", s => s.tasks([blocked("Owner-held. Awaiting land.")])],
  ["recorded held goal", s => s.tasks([blocked("HELD (Hub65): owner yes/no asked ~10:08 PM ET 12-23; Hub65 merges+pushes 6d210127b on yes. Card parked. No lane work.")])],
  ["recorded historical Hub handoff", s => s.tasks([blocked("PASS 0/0/0 Bug1094 on 0f2bfd048; sent Hub as 3937 candidate; idea-3937 open")])],
  ["reason-only handoff", s => s.tasks([blocked("Review passed", "Awaiting land by Hub")])],
  ["empty reason field", s => s.tasks([blocked("WAIT Hub push", "")])],
  ...["HOLD", "FAIL", "SUITE_FAIL", "canceled", "owner ok", "owner yes/no", "pending owner"].map(
    suffix => [suffix, s => s.tasks([blocked(`WAIT Hub push: ${suffix}`)])],
  ),
  ["Overlord todo with no live Overlord", s => {
    s.cards();
    s.tasks([{ id: "hub-todo", status: "todo" }], "vs");
  }],
  ["todo in a one-chat lane", s => {
    s.cards();
    s.teams[0].lanes.find(({ id }) => id === "art").controller = "one-chat";
    s.tasks([{ id: "one-chat-todo", status: "todo" }], "art");
  }],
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
  ["explicitly parked card", s => s.cards({ ...nextCard, status: "parked", parkedAt: "2026-12-30T11:00:00Z" })],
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
