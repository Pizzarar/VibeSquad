import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { routesOfFamily } from "../server/provider-registry.mjs";
import { quotaWindowCaps } from "../server/provider-failover.mjs";
import { createIdleLaneKick, openPlanBlocks, openSpecBlocks, runningLaneWorkers, openTaskUnits, laneHasOpenNeedsYou, laneOpenWork, blockerHeldFromLogText, readCapFamilies, kickText, queuedTipsFromHubLogText, armedWatchItems, IDLE_KICK_QUEUED_TTL_MS } from "../server/idle-lane-kick.mjs";
import { readSchedulerState } from "../server/studio-scheduler.mjs";

const TEAMS = [{ id: "vs", name: "VS", lanes: [{ id: "vs", hub: true }, { id: "bug" }, { id: "art" }] }];
const MIN = 60_000;

const dirs = [];
test.after(() => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });
const ag = (id, role, lane, extra = {}) => ({ id, status: "idle", labels: { role, team: "vs", lane }, ...extra });

function setup(over = {}) {
  let t = over.startAt ?? 1_000_000;
  const sent = [];
  const logs = [];
  const sendOptions = [];
  const agents = over.agents ?? [ag("L", "lead", "bug"), ag("OV", "lead", "vs")];
  const kick = createIdleLaneKick({
    teams: () => TEAMS,
    listAgents: async () => agents,
    send: async (id, text, opts) => {
      sent.push({ id, text });
      sendOptions.push(opts);
    },
    log: (e) => logs.push(e.text),
    now: () => t,
    armedOwners: async () => new Set(),
    openNeedsYou: () => false,
    openWork: () => ["unit-x: do thing"],
    ...over.deps,
  });
  return { kick, sent, logs, agents, sendOptions, advance: (ms) => (t += ms) };
}

function setupQuietHours(startAt, overrides = {}, inbox) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-")); dirs.push(home);
  const quietHours = { enabled: true, start: "04:00", end: "04:10", exemptSquads: [], until: null, ...overrides };
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ runner: { quietHours } }));
  if (inbox) fs.writeFileSync(path.join(home, "inbox.json"), JSON.stringify(inbox));
  return setup({
    startAt: Date.parse(startAt),
    deps: { baseHome: home, rootDir: home, env: {}, ...(inbox ? { openWork: undefined } : {}) },
  });
}

test("quiet hours suppress an inbox kick and leave it eligible when the window ends", async () => {
  const card = { id: "idea-2587", title: "New", teamId: "vs", laneId: "bug", status: "accepted" };
  const s = setupQuietHours("2026-12-15T03:54:00Z", {}, [card]);
  await s.kick.tick();
  s.advance(10 * MIN);
  assert.deepEqual(await s.kick.tick(), []);
  assert.deepEqual(s.sent, []);
  assert.deepEqual(s.logs, []);

  s.advance(6 * MIN);
  assert.deepEqual(await s.kick.tick(), [{ lane: "bug", action: "kick", item: "idea-2587 New" }]);
  assert.equal(s.sent[0].id, "L");
  assert.deepEqual(s.logs, ["idle-kick lane=bug item=idea-2587 New"]);
});

test("quiet hours suppress escalation without consuming it", async () => {
  const s = setupQuietHours("2026-12-15T03:45:00Z");
  await s.kick.tick();
  s.advance(10 * MIN);
  assert.equal((await s.kick.tick())[0].action, "kick");

  s.agents[0].status = "running";
  await s.kick.tick();
  s.agents[0].status = "idle";
  await s.kick.tick();
  s.advance(10 * MIN);
  assert.deepEqual(await s.kick.tick(), []);
  assert.deepEqual(s.sent.map(({ id }) => id), ["L"]);
  assert.deepEqual(s.logs, ["idle-kick lane=bug item=unit-x: do thing"]);

  s.advance(5 * MIN);
  assert.equal((await s.kick.tick())[0].action, "escalate");
  assert.deepEqual(s.sent.map(({ id }) => id), ["L", "OV"]);
  assert.equal(s.logs.at(-1), "idle-escalate lane=bug item=unit-x: do thing");
  assert.deepEqual(s.sendOptions, [{ serverPing: true }, { serverPing: true }]);
});

for (const [name, overrides] of [
  ["Squad is exempt", { exemptSquads: ["VS"] }],
  ["quiet hours are disabled", { enabled: false }],
  ["quiet hours have expired", { until: "2026-12-15T04:03:00Z" }],
]) {
  test(`idle kick proceeds during the configured window when ${name}`, async () => {
    const s = setupQuietHours("2026-12-15T03:54:00Z", overrides);
    await s.kick.tick();
    s.advance(10 * MIN);
    assert.equal((await s.kick.tick())[0].action, "kick");
    assert.deepEqual(s.sent, [{ id: "L", text: kickText("unit-x: do thing") }]);
    assert.deepEqual(s.logs, ["idle-kick lane=bug item=unit-x: do thing"]);
  });
}

test("idle < 10 min: no kick; at 10 min: one kick, never twice per episode", async () => {
  const s = setup();
  await s.kick.tick();
  s.advance(9 * MIN);
  await s.kick.tick();
  assert.equal(s.sent.length, 0);
  s.advance(2 * MIN);
  const r = await s.kick.tick();
  assert.deepEqual(r.map((x) => x.action), ["kick"]);
  assert.deepEqual(s.sent, [{ id: "L", text: kickText("unit-x: do thing") }]);
  assert.deepEqual(s.logs, ["idle-kick lane=bug item=unit-x: do thing"]);
  s.advance(5 * MIN);
  await s.kick.tick();
  assert.equal(s.sent.length, 1);
});

test("second idle episode on same item within 30 min escalates to the hub lead, once", async () => {
  const s = setup();
  await s.kick.tick();
  s.advance(11 * MIN);
  await s.kick.tick(); // kick
  s.agents[0].status = "running";
  s.advance(1 * MIN);
  await s.kick.tick(); // episode ends
  s.agents[0].status = "idle";
  await s.kick.tick();
  s.advance(11 * MIN); // 23 min after kick
  const r = await s.kick.tick();
  assert.deepEqual(r.map((x) => x.action), ["escalate"]);
  assert.equal(s.sent.at(-1).id, "OV");
  assert.match(s.logs.at(-1), /^idle-escalate lane=bug item=/);
  s.advance(5 * MIN);
  await s.kick.tick();
  assert.equal(s.sent.length, 2);
});

test("second episode after the 30 min window: no re-kick and no late escalation for the same item", async () => {
  const s = setup();
  await s.kick.tick();
  s.advance(11 * MIN);
  await s.kick.tick();
  s.agents[0].status = "running";
  s.advance(1 * MIN);
  await s.kick.tick();
  s.agents[0].status = "idle";
  await s.kick.tick();
  s.advance(35 * MIN);
  assert.deepEqual(await s.kick.tick(), []);
  s.advance(60 * MIN);
  assert.deepEqual(await s.kick.tick(), []);
  assert.equal(s.sent.length, 1);
});

test("a changed top item is kicked again; at most 1 kick + 1 escalation per item over many episodes", async () => {
  let top = "A";
  const s = setup({ deps: { openWork: () => [top] } });
  const episode = async () => {
    s.agents[0].status = "running";
    await s.kick.tick();
    s.agents[0].status = "idle";
    await s.kick.tick();
    s.advance(11 * MIN);
    return s.kick.tick();
  };
  assert.equal((await episode())[0].action, "kick");
  assert.equal((await episode())[0].action, "escalate");
  for (let i = 0; i < 4; i++) assert.deepEqual(await episode(), []);
  top = "B";
  assert.equal((await episode())[0].action, "kick");
});

test("multi-Squad: escalation goes to the SAME Squad's Overlord, never another's", async () => {
  const teams = [
    { id: "vs", lanes: [{ id: "vs", hub: true }, { id: "bug" }] },
    { id: "efi", lanes: [{ id: "efi", hub: true }, { id: "bug" }] },
  ];
  const mk = (id, role, team, lane) => ({ id, status: "idle", labels: { role, team, lane } });
  const s = setup({ agents: [mk("L", "lead", "efi", "bug"), mk("OVvs", "lead", "vs", "vs"), mk("OVefi", "lead", "efi", "efi")], deps: { teams: () => teams } });
  const episode = async () => {
    s.agents[0].status = "running";
    await s.kick.tick();
    s.agents[0].status = "idle";
    await s.kick.tick();
    s.advance(11 * MIN);
    return s.kick.tick();
  };
  await episode();
  await episode();
  assert.deepEqual(s.sent.map((x) => x.id), ["L", "OVefi"]);
});

test("openTaskUnits: only live states are open work (superseded/dropped/done/blocked are not)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-")); dirs.push(dir);
  const f = path.join(dir, "TASKS.json");
  fs.writeFileSync(f, JSON.stringify({ units: ["todo", "running", "done", "superseded", "dropped", "blocked", "weird"].map((st) => ({ id: st, status: st })) }));
  assert.deepEqual(await openTaskUnits(f), ["todo", "running"]);
});

test("laneHasOpenNeedsYou: label, log tail, answered by a later decision", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-")); dirs.push(home);
  fs.mkdirSync(path.join(home, "logs"));
  const f = path.join(home, "logs", "vs--bug.jsonl");
  const line = (type, ts) => JSON.stringify({ ts: new Date(ts).toISOString(), type, text: "x" }) + "\n";
  const now = Date.now();
  assert.equal(await laneHasOpenNeedsYou({ teamId: "vs", laneId: "bug", baseHome: home, nowMs: now }), false);
  assert.equal(await laneHasOpenNeedsYou({ teamId: "vs", laneId: "bug", baseHome: home, agents: [{ labels: { "needs-you": "r" } }] }), true);
  fs.writeFileSync(f, line("needs-you", now - 3 * 24 * 3_600_000)); // 3 days old, beyond the old 24h cap
  assert.equal(await laneHasOpenNeedsYou({ teamId: "vs", laneId: "bug", baseHome: home, nowMs: now }), true);
  fs.appendFileSync(f, line("decision", now - 1000));
  assert.equal(await laneHasOpenNeedsYou({ teamId: "vs", laneId: "bug", baseHome: home, nowMs: now }), false);
});

test("w24-rest-lows L2: laneHasOpenNeedsYou stays true when a withdrawal decision closes one card while another is still open", async () => {
  const { logItemId } = await import("../server/decisions.mjs");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-l2-")); dirs.push(home);
  fs.mkdirSync(path.join(home, "logs"));
  const f = path.join(home, "logs", "vs--bug.jsonl");
  const now = Date.now();
  const cardB = { ts: new Date(now - 30_000).toISOString(), agent: "rn-lead1", lane: "bug", team: "vs", type: "needs-you", text: "original question B" };
  const cardA = { ts: new Date(now - 20_000).toISOString(), agent: "rn-lead1", lane: "bug", team: "vs", type: "needs-you", text: "duplicate question A" };
  const idB = logItemId("vs", cardB);
  const idA = logItemId("vs", cardA);
  const withdrawA = { ts: new Date(now - 10_000).toISOString(), agent: "rn-lead1", lane: "bug", team: "vs", type: "decision", text: `duplicate of ${idB}`, closes: [idA], withdrawn: true, duplicateOf: idB };
  fs.writeFileSync(f, [cardB, cardA, withdrawA].map((e) => JSON.stringify(e)).join("\n") + "\n");
  assert.equal(await laneHasOpenNeedsYou({ teamId: "vs", laneId: "bug", baseHome: home, nowMs: now }), true, "card B is still open after withdrawing duplicate A");
  const withdrawB = { ts: new Date(now - 5_000).toISOString(), agent: "rn-lead1", lane: "bug", team: "vs", type: "decision", text: "withdrawn", closes: [idB], withdrawn: true };
  fs.appendFileSync(f, JSON.stringify(withdrawB) + "\n");
  assert.equal(await laneHasOpenNeedsYou({ teamId: "vs", laneId: "bug", baseHome: home, nowMs: now }), false, "false once both cards are withdrawn");
});

test("laneOpenWork: parked cards (with or without parkedAt) and archived/handed-off/rejected are skipped; accepted and legacy count; scoped to the Squad AND lane (idea-4484)", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-")); dirs.push(home);
  fs.writeFileSync(path.join(home, "inbox.json"), JSON.stringify([
    { id: "idea-1", title: "new parked", teamId: "vs", laneId: "bug", status: "parked" },
    { id: "idea-2", title: "explicit park", teamId: "vs", laneId: "bug", status: "parked", parkedAt: "2026-11-21T08:00:00.000Z" },
    { id: "idea-3", title: "archived", teamId: "vs", laneId: "bug", status: "archived" },
    { id: "idea-4", title: "accepted", teamId: "vs", laneId: "bug", status: "accepted" },
    { id: "idea-5", title: "handed-off", teamId: "vs", laneId: "bug", status: "handed-off" },
    { id: "idea-6", title: "rejected", teamId: "vs", laneId: "bug", status: "rejected" },
    { id: "idea-7", title: "legacy", teamId: "vs", laneId: "bug" },
    { id: "idea-8", title: "other squad", teamId: "efi", laneId: "bug", status: "accepted" },
    { id: "idea-9", title: "other lane", teamId: "vs", laneId: "art", status: "accepted" },
  ]));
  const items = await laneOpenWork({ teamId: "vs", laneId: "bug", rootDir: home, baseHome: home });
  assert.deepEqual(items, ["idea-4 accepted", "idea-7 legacy"]);
});

for (const [name, cards, expectKick, expectText] of [
  ["a parked card without parkedAt or parkUntil does not nudge", [{ id: "n1", title: "new", teamId: "vs", laneId: "bug", status: "parked" }], false, null],
  ["r8 unstamped review card with missing source stays quiet", [{ id: "r8", title: "review", reviewMediums: { reviewerId: "rn-gone" }, teamId: "vs", laneId: "bug", status: "accepted" }], false, null],
  ["an explicitly parked card (parkedAt) does not", [{ id: "p1", title: "parked", teamId: "vs", laneId: "bug", status: "parked", parkedAt: "2026-11-21T08:00:00.000Z" }], false, null],
  ["an archived card does not", [{ id: "a1", title: "archived", teamId: "vs", laneId: "bug", status: "archived" }], false, null],
  ["an accepted card nudges", [{ id: "c1", title: "accepted", teamId: "vs", laneId: "bug", status: "accepted" }], true, /c1 accepted/],
]) {
  test(`idle-kick (idea-481): ${name}`, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-")); dirs.push(home);
    fs.writeFileSync(path.join(home, "inbox.json"), JSON.stringify(cards));
    let t = 1_000_000;
    const sent = [];
    const kick = createIdleLaneKick({
      rootDir: home,
      baseHome: home,
      teams: () => TEAMS,
      listAgents: async () => [ag("L", "lead", "bug"), ag("OV", "lead", "vs")],
      send: async (id, text) => sent.push({ id, text }),
      log: () => {},
      now: () => t,
    });
    await kick.tick();
    t += 11 * MIN;
    const r = await kick.tick();
    if (expectKick) {
      assert.equal(r.length, 1, JSON.stringify(r));
      assert.equal(sent.length, 1);
      assert.match(sent[0].text, expectText);
      if (cards[0].status === "accepted") assert.doesNotMatch(sent[0].text, /--park/);
    } else {
      assert.deepEqual(r, []);
      assert.equal(sent.length, 0);
    }
  });
}

test("idle-kick rechecks a hold set while an open card is cached", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-")); dirs.push(home);
  const inbox = path.join(home, "inbox.json");
  const card = { id: "idea-1", title: "New", teamId: "vs", laneId: "bug", status: "accepted" };
  fs.writeFileSync(inbox, JSON.stringify([card]));
  let t = 1_000_000;
  let freshStatus = "running";
  const sent = [];
  const kick = createIdleLaneKick({
    rootDir: home,
    baseHome: home,
    teams: () => TEAMS,
    listAgents: async () => [ag("L", "lead", "bug")],
    freshAgent: async () => ({ status: freshStatus }),
    send: async (id, text) => sent.push({ id, text }),
    log: () => {},
    now: () => t,
  });
  await kick.tick();
  t += 11 * MIN;
  assert.deepEqual(await kick.tick(), []); // Work is cached, but the fresh agent is busy.
  fs.writeFileSync(inbox, JSON.stringify([{ ...card, status: "parked", parkedAt: new Date(t).toISOString() }]));
  freshStatus = "idle";
  t += MIN;
  assert.deepEqual(await kick.tick(), []);
  assert.deepEqual(sent, []);
});

test("laneOpenWork (idea-2236): held/parked cards skipped; accepted counts (idea-4484)", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-")); dirs.push(home);
  const c = "2026-12-05T22:00:00.000Z", u = "2026-12-06T22:00:00.000Z";
  fs.writeFileSync(path.join(home, "inbox.json"), JSON.stringify([
    { id: "idea-1", title: "parked", teamId: "vs", laneId: "bug", status: "parked", createdAt: c, updatedAt: u, parkedAt: u },
    { id: "idea-2", title: "bounced", teamId: "vs", laneId: "bug", status: "parked", createdAt: c, updatedAt: u },
    { id: "idea-4", title: "accepted", teamId: "vs", laneId: "bug", status: "accepted", createdAt: c, updatedAt: u },
    { id: "idea-5", title: "held", teamId: "vs", laneId: "bug", status: "held", createdAt: c, updatedAt: c },
  ]));
  const items = await laneOpenWork({ teamId: "vs", laneId: "bug", rootDir: home, baseHome: home, cappedFamilies: () => [] });
  assert.deepEqual(items, ["idea-4 accepted"]);
});

test("laneOpenWork (idea-3400): a fresh blocker naming a card holds it (accepted too); updated-after, a later decision/done, TTL and other cards unhold", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-")); dirs.push(home);
  fs.mkdirSync(path.join(home, "logs"));
  const now = Date.now(), at = (ms) => new Date(now - ms).toISOString();
  const card = (id, extra = {}) => ({ id, title: id, teamId: "vs", laneId: "bug", status: "accepted", updatedAt: at(5 * 24 * 3_600_000), ...extra });
  const write = (cards, entries) => {
    fs.writeFileSync(path.join(home, "inbox.json"), JSON.stringify(cards));
    fs.writeFileSync(path.join(home, "logs", "vs--bug.jsonl"), entries.map((e) => JSON.stringify({ agent: "lead", ...e })).join("\n") + "\n");
  };
  const run = async () => laneOpenWork({ teamId: "vs", laneId: "bug", rootDir: home, baseHome: home, cappedFamilies: () => [] });
  const blocker = (ms, text = "waiting on idea-1 external") => ({ type: "blocker", ts: at(ms), text });
  // fresh blocker holds the accepted card; a blocker naming another card does not
  write([card("idea-1"), card("idea-2")], [blocker(60_000)]);
  assert.deepEqual(await run(), ["idea-2 idea-2"]);
  // card updated after the blocker is unheld
  write([card("idea-1", { updatedAt: at(1_000) }), card("idea-2")], [blocker(60_000)]);
  assert.deepEqual(await run(), ["idea-1 idea-1", "idea-2 idea-2"]);
  // a later decision / done naming it releases; an earlier one does not
  write([card("idea-1")], [blocker(60_000), { type: "decision", ts: at(1_000), text: "idea-1 unblocked" }]);
  assert.deepEqual(await run(), ["idea-1 idea-1"]);
  write([card("idea-1")], [blocker(60_000), { type: "done", ts: at(1_000), text: "idea-1 shipped", pass: true }]);
  assert.deepEqual(await run(), ["idea-1 idea-1"]);
  write([card("idea-1")], [{ type: "decision", ts: at(120_000), text: "idea-1 noted" }, blocker(60_000)]);
  assert.deepEqual(await run(), []);
  // TTL: a 7h-old blocker no longer holds
  write([card("idea-1")], [blocker(7 * 3_600_000)]);
  assert.deepEqual(await run(), ["idea-1 idea-1"]);
  assert.equal(blockerHeldFromLogText(JSON.stringify(blocker(60_000)), now, 30_000).size, 0);
  // a blocker-held card is the only open item: the lane is not kicked
  write([card("idea-1")], [blocker(60_000)]);
  assert.deepEqual(await run(), []);
});

test("laneOpenWork (idea-2236): claude-cross skipped while gemini capped via the REAL cap reader, counted when uncapped or unreadable", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-")); dirs.push(home);
  const capsFile = path.join(home, "capped-providers.json");
  fs.writeFileSync(path.join(home, "inbox.json"), JSON.stringify([
    { id: "idea-3", title: "spot", teamId: "vs", laneId: "bug", status: "accepted", source: "claude-cross" },
  ]));
  const args = { teamId: "vs", laneId: "bug", rootDir: home, baseHome: home };
  const prev = process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH;
  process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = capsFile;
  try {
    fs.writeFileSync(capsFile, JSON.stringify({ capped: { gemini: { reason: "capped", resetsAt: new Date(Date.now() + 3_600_000).toISOString() } } }));
    assert.deepEqual(await laneOpenWork(args), []);
    fs.writeFileSync(capsFile, JSON.stringify({ capped: {} }));
    assert.deepEqual(await laneOpenWork(args), ["idea-3 spot"]);
    fs.writeFileSync(capsFile, "{not json");
    assert.deepEqual(await laneOpenWork(args), ["idea-3 spot"]);
  } finally {
    if (prev === undefined) delete process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH; else process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = prev;
  }
});

test("open work and registry reads are cached across ticks within the TTL", async () => {
  let calls = 0;
  const s = setup({ deps: { openWork: (_team, lane) => (calls += lane === "bug" ? 1 : 0, ["A"]) } });
  await s.kick.tick();
  s.advance(11 * MIN);
  await s.kick.tick(); // kicks, 1 read
  assert.equal(calls, 1);
});

test("idle dispatch rechecks a newly held cached card and kicks it after evidence arrives", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-")); dirs.push(home);
  const startAt = Date.parse("2026-12-30T15:19:00Z");
  const s = setup({ startAt, deps: { baseHome: home, rootDir: home, openWork: undefined } });
  const inbox = path.join(home, "inbox.json");
  const card = { id: "review-4337", title: "Review pair", teamId: "vs", laneId: "bug", status: "accepted" };
  fs.writeFileSync(inbox, JSON.stringify([card]));
  await s.kick.tick();
  s.advance(10 * MIN);
  assert.equal((await s.kick.tick())[0].action, "kick");

  s.agents[0].status = "running";
  await s.kick.tick();
  s.agents[0].status = "idle";
  await s.kick.tick();
  fs.writeFileSync(inbox, JSON.stringify([{ ...card, evidenceWaitAt: new Date(startAt + 11 * MIN).toISOString() }]));
  s.advance(10 * MIN);
  assert.deepEqual(await s.kick.tick(), []);

  fs.mkdirSync(path.join(home, "logs"));
  fs.writeFileSync(path.join(home, "logs", "vs--bug.jsonl"), [
    { ts: new Date(startAt + 21 * MIN).toISOString(), type: "done", refs: ["Evidence:REVIEW-4337"] },
    { ts: new Date(startAt + 10 * MIN).toISOString(), type: "metric" },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  s.advance(10 * MIN);
  assert.deepEqual(await s.kick.tick(), [{ lane: "bug", action: "kick", item: "review-4337 Review pair" }]);
});

test("evidence scanning stops in log history older than every active wait", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-")); dirs.push(home);
  fs.writeFileSync(path.join(home, "inbox.json"), JSON.stringify([{
    id: "idea-1", title: "Review pair", teamId: "vs", laneId: "bug", status: "accepted",
    evidenceWaitAt: "2026-12-30T15:19:00.000Z",
  }]));
  fs.mkdirSync(path.join(home, "logs"));
  const log = path.join(home, "logs", "vs--bug.jsonl");
  const olderLine = JSON.stringify({ ts: "2026-12-30T15:18:00.000Z", type: "metric", text: "x".repeat(100) }) + "\n";
  fs.writeFileSync(log, olderLine.repeat(4000));

  const open = fs.promises.open;
  const readPositions = [];
  t.mock.method(fs.promises, "open", async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file === log) {
      const read = handle.read.bind(handle);
      t.mock.method(handle, "read", (buf, offset, length, position) => {
        readPositions.push(position);
        return read(buf, offset, length, position);
      });
    }
    return handle;
  });
  assert.deepEqual(await laneOpenWork({
    teamId: "vs", laneId: "bug", rootDir: home, baseHome: home, nowMs: Date.parse("2026-12-30T15:20:00Z"),
  }), []);
  assert.ok(readPositions.length > 0);
  assert.ok(readPositions.every((position) => position > 0), "the scan should leave older chunks unread");
});

for (const { name, refs, answered, other, unscoped, unit, expected } of [
  { name: "scoped question leaves independent work eligible", refs: ["idea-1"], other: true, expected: "idea-2 Independent work" },
  { name: "unscoped question holds the lane", other: true },
  { name: "an unscoped question still holds the lane alongside a scoped question", refs: ["idea-1"], other: true, unscoped: true },
  { name: "answered question releases the card", refs: ["idea-1"], answered: true, other: true, expected: "idea-1 Owner decision" },
  { name: "only held work remains", refs: ["idea-1"] },
  { name: "a held unit leaves inbox work eligible", refs: ["held-unit"], unit: true, other: true, expected: "idea-2 Independent work" },
  { name: "a blocked unit leaves inbox work eligible", refs: ["held-unit"], unit: "blocked", other: true, expected: "idea-2 Independent work" },
]) {
  test(`idea-4362: ${name}`, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-")); dirs.push(home);
    fs.mkdirSync(path.join(home, "logs"));
    const log = path.join(home, "logs", "vs--bug.jsonl");
    const startAt = Date.parse("2026-12-30T15:00:00Z");
    const entry = (type, offset, text) => JSON.stringify({ type, ts: new Date(startAt + offset).toISOString(), text, refs }) + "\n";
    const card = (id, title) => ({ id, title, teamId: "vs", laneId: "bug" });
    const cards = unit ? [] : [card("idea-1", "Owner decision")];
    if (other) cards.push(card("idea-2", "Independent work"));
    fs.writeFileSync(path.join(home, "inbox.json"), JSON.stringify(cards));
    if (unit) {
      const laneDir = path.join(home, "docs", "lanes", "bug");
      fs.mkdirSync(laneDir, { recursive: true });
      fs.writeFileSync(path.join(laneDir, "TASKS.json"), JSON.stringify({ units: [{ id: "held-unit", status: unit === "blocked" ? "blocked" : "todo", goal: "Owner decision" }] }));
    }
    const s = setup({ startAt, deps: { baseHome: home, rootDir: home, openNeedsYou: undefined, openWork: undefined, workTtlMs: 60 * MIN } });
    await s.kick.tick();
    // The question can arrive after the scheduler has cached the inbox.
    fs.writeFileSync(log, entry("needs-you", MIN, "Which option should we use?"));
    if (unscoped) fs.appendFileSync(log, JSON.stringify({ type: "needs-you", ts: new Date(startAt + 2 * MIN).toISOString(), text: "Can we proceed?" }) + "\n");
    if (answered) fs.appendFileSync(log, entry("decision", 2 * MIN, "Use the first option"));
    s.advance(11 * MIN);
    assert.deepEqual(await s.kick.tick(), expected ? [{ lane: "bug", action: "kick", item: expected }] : []);
    if (expected) assert.deepEqual(s.sent.map(({ id, text }) => [id, text.split(" Inbox card ")[0]]), [["L", kickText(expected)]]);
    else assert.deepEqual(s.sent, []);
  });
}

for (const [name, over] of [
  ["running worker", { agents: [ag("L", "lead", "bug"), ag("W", "worker", "bug", { status: "running" })] }],
  ["armed watch", { deps: { armedOwners: async () => new Set(["L"]) } }],
  ["open needs-you", { deps: { openNeedsYou: () => true } }],
  ["needs-you label on the lead", { deps: { openNeedsYou: undefined }, agents: [ag("L", "lead", "bug", { labels: { role: "lead", team: "vs", lane: "bug", "needs-you": "blocked" } })] }],
  ["pending permission", { agents: [ag("L", "lead", "bug", { pendingPermissions: [{ id: "p" }] })] }],
  ["no open work", { deps: { openWork: () => [] } }],
  ["lead mid-turn per fresh status", { deps: { freshAgent: async () => ({ status: "running" }) } }],
  ["hub lane with only cards or plan blocks", { agents: [ag("OV", "lead", "vs")] }],
]) {
  test(`exclusion: ${name} -> no kick`, async () => {
    const s = setup(over);
    await s.kick.tick();
    s.advance(30 * MIN);
    await s.kick.tick();
    assert.equal(s.sent.length, 0);
  });
}

test("Buddy is the target when the lane has no lead", async () => {
  const s = setup({ agents: [ag("B", "brainstorm", "art")] });
  await s.kick.tick();
  s.advance(11 * MIN);
  await s.kick.tick();
  assert.equal(s.sent[0].id, "B");
});

test("a Buddy turning blocks the kick for a lead lane", async () => {
  const s = setup({ agents: [ag("L", "lead", "bug"), ag("B", "brainstorm", "bug", { status: "running" })] });
  await s.kick.tick();
  s.advance(30 * MIN);
  await s.kick.tick();
  assert.equal(s.sent.length, 0);
});

test("openPlanBlocks lists non-PASS blocks only", () => {
  const md = "- K1 idle kick: todo\n- K2 thing PASS abc\n- T3 x (pending)\nprose todo";
  assert.deepEqual(openPlanBlocks(md), ["plan block K1", "plan block T3"]);
});

test("openPlanBlocks (idea-835): with an In flight section, Decided-style lines naming PENDING are not plan blocks", () => {
  const md = "## Decided\n- O2 review FAIL, row stays PENDING\n\n## In flight\n- K1 idle kick: todo\n- K2 done PASS\n\n## Open\n- Z9 later: pending";
  assert.deepEqual(openPlanBlocks(md), ["plan block K1"]);
});

test("laneOpenWork (idea-569): plan blocks drop when the plan has a done PASS log entry or says COMPLETE; an unfinished plan still counts", async () => {
  const mk = (planBody, logLines) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-")); dirs.push(home);
    fs.mkdirSync(path.join(home, "docs", "brainstorm"), { recursive: true });
    fs.writeFileSync(path.join(home, "docs", "brainstorm", "bug.md"), "Plan: docs/PLAN_X.md\n- G3b todo\n");
    if (planBody != null) fs.writeFileSync(path.join(home, "docs", "PLAN_X.md"), planBody);
    fs.mkdirSync(path.join(home, "logs"), { recursive: true });
    fs.writeFileSync(path.join(home, "logs", "vs--bug.jsonl"), logLines.map((l) => JSON.stringify(l)).join("\n"));
    return home;
  };
  const run = (home) => laneOpenWork({ teamId: "vs", laneId: "bug", rootDir: home, baseHome: home });
  assert.deepEqual(await run(mk("# X\nStatus: in progress\n", [])), ["plan block G3b"]);
  assert.deepEqual(await run(mk("# X\nStatus: COMPLETE\n", [])), []);
  assert.deepEqual(await run(mk(null, [{ type: "done", plan: "docs/PLAN_X.md", pass: true }])), []);
  assert.deepEqual(await run(mk(null, [{ type: "done", plan: "docs/PLAN_X.md" }])), ["plan block G3b"]); // done without PASS is not complete
});

test("laneOpenWork (idea-569 review): anchored COMPLETE; active plan = last named; a done PASS for a different plan does not suppress", async () => {
  const mk = (brief, plans, logLines = []) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-")); dirs.push(home);
    fs.mkdirSync(path.join(home, "docs", "brainstorm"), { recursive: true });
    fs.writeFileSync(path.join(home, "docs", "brainstorm", "bug.md"), brief);
    for (const [n, body] of Object.entries(plans)) fs.writeFileSync(path.join(home, "docs", n), body);
    fs.mkdirSync(path.join(home, "logs"), { recursive: true });
    fs.writeFileSync(path.join(home, "logs", "vs--bug.jsonl"), logLines.map((l) => JSON.stringify(l)).join("\n"));
    return home;
  };
  const run = (home) => laneOpenWork({ teamId: "vs", laneId: "bug", rootDir: home, baseHome: home });
  const one = "Plan: docs/PLAN_X.md\n- G3b todo\n";
  for (const body of ["Status: NOT COMPLETE\n", "Status: in progress (A1 COMPLETE, A2 todo)\n", "We still need to complete this. Status: open\n", "Status: COMPLETELY wrong\n"]) {
    assert.deepEqual(await run(mk(one, { "PLAN_X.md": body })), ["plan block G3b"], body);
  }
  for (const body of ["**Status:** COMPLETE\n", "- Status — COMPLETE (shipped)\n", "# T\n\nStatus: COMPLETE\n"]) assert.deepEqual(await run(mk(one, { "PLAN_X.md": body })), [], body);
  // old done plan + new open plan (last named is active)
  const two = "Old: docs/PLAN_OLD.md\nPlan: docs/PLAN_NEW.md\n- H1 todo\n";
  assert.deepEqual(await run(mk(two, { "PLAN_OLD.md": "Status: COMPLETE\n", "PLAN_NEW.md": "Status: in progress\n" }, [{ type: "done", plan: "docs/PLAN_OLD.md", pass: true }])), ["plan block H1"]);
  assert.deepEqual(await run(mk(two, { "PLAN_NEW.md": "Status: COMPLETE\n" })), []);
});

test("readCapFamilies (idea-2236 gap): merges manual and quota-window caps, each source fail-open", () => {
  assert.deepEqual(readCapFamilies({ readCaps: () => [], readQuota: () => ["Gemini"] }), ["antigravity-cli"]);
  assert.deepEqual(readCapFamilies({ readCaps: () => ["opencode"], readQuota: () => [] }), ["opencode"]);
  assert.equal(readCapFamilies({ readCaps: () => { throw new Error("x"); }, readQuota: () => ["antigravity-cli"] }).length, 1);
  assert.deepEqual(readCapFamilies({ readCaps: () => ["gemini"], readQuota: () => { throw new Error("x"); } }), ["antigravity-cli"]);
  assert.deepEqual(readCapFamilies({ readCaps: () => { throw new Error("x"); }, readQuota: () => { throw new Error("y"); } }), []);
});

test("laneOpenWork (idea-2236 gap): claude-cross skipped on a quota-only gemini cap; absent/stale quota or other-family cap not skipped; manual cap still works", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-")); dirs.push(home);
  fs.writeFileSync(path.join(home, "inbox.json"), JSON.stringify([
    { id: "idea-3", title: "spot", teamId: "vs", laneId: "bug", status: "accepted", source: "claude-cross" },
  ]));
  const run = (caps) => laneOpenWork({ teamId: "vs", laneId: "bug", rootDir: home, baseHome: home, cappedFamilies: () => readCapFamilies(caps) });
  const row = (id, used) => ({ id, status: "ok", windows: [{ window: "weekly", usedPct: used, resetsAt: "2026-12-12T22:32:00Z" }] });
  const quotaOf = (list) => () => quotaWindowCaps(list, Date.parse("2026-12-12T18:00:00Z")).map((c) => c.family);
  assert.deepEqual(await run({ readCaps: () => [], readQuota: quotaOf([row(routesOfFamily("gemini")[0], 100)]) }), []);
  assert.deepEqual(await run({ readCaps: () => [], readQuota: quotaOf([]) }), ["idea-3 spot"]);
  assert.deepEqual(await run({ readCaps: () => [], readQuota: quotaOf([row("claude", 100)]) }), ["idea-3 spot"]);
  assert.deepEqual(await run({ readCaps: () => ["gemini"], readQuota: () => { throw new Error("no usage"); } }), []);
});

test("laneOpenWork (bug-2328 L1/L2): default readers use baseHome: fresh agy 100% in <home>/runner/limits.jsonl skips claude-cross, stale reading counts; manual cap read from <home>/capped-providers.json", async () => {
  const root = path.join(os.homedir(), ".cache", "vs-test-tmp", "bug-2328");
  fs.mkdirSync(root, { recursive: true });
  const mk = (rows) => {
    const home = fs.mkdtempSync(path.join(root, "ilk-")); dirs.push(home);
    fs.writeFileSync(path.join(home, "inbox.json"), JSON.stringify([
      { id: "idea-3", title: "spot", teamId: "vs", laneId: "bug", status: "accepted", source: "claude-cross" },
    ]));
    fs.mkdirSync(path.join(home, "runner"));
    fs.writeFileSync(path.join(home, "runner", "limits.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return home;
  };
  const run = (home) => laneOpenWork({ teamId: "vs", laneId: "bug", rootDir: home, baseHome: home });
  const iso = (ms) => new Date(Date.now() + ms).toISOString();
  const fresh = mk([{ at: iso(-60_000), provider: "antigravity-cli", window: "weekly", usedPct: 100, resetsAt: iso(3 * 3600_000) }]);
  assert.deepEqual(await run(fresh), []);
  const stale = mk([{ at: iso(-10 * 3600_000), provider: "antigravity-cli", window: "5h", usedPct: 100 }]);
  assert.deepEqual(await run(stale), ["idea-3 spot"]);
  const manual = mk([]);
  fs.writeFileSync(path.join(manual, "capped-providers.json"), JSON.stringify({ capped: { gemini: { updatedAt: new Date().toISOString() } } }));
  assert.deepEqual(await run(manual), []);
});

test("idea-2609: idle-lane-kick reads scheduler state once per tick across multiple gate checks and preserves corrupt-state refusal", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-2609-")); dirs.push(home);
  const reg = [{ id: "vs", name: "VS", lanes: [{ id: "vs", hub: true }, { id: "art" }, { id: "bug" }] }];
  fs.writeFileSync(path.join(home, "teams.json"), JSON.stringify({
    teams: [{ ...reg[0], direction: { autonomy: "health" } }],
  }));
  const stateDir = path.join(home, "studio-scheduler");
  fs.mkdirSync(stateDir, { recursive: true });
  const statePath = path.join(stateDir, "state.json");
  fs.writeFileSync(statePath, JSON.stringify({
    projects: { vs: { posture: "maintain" } },
    work: {
      w1: { workId: "w1", project: "vs", lane: "art", kind: "deliver", state: "queued", dependencies: [] },
      w2: { workId: "w2", project: "vs", lane: "art", kind: "deliver", state: "queued", dependencies: [] },
      w3: { workId: "w3", project: "vs", lane: "art", kind: "deliver", maintenance: true, state: "active", dependencies: [] },
    },
    slots: ["w3"],
    events: [], opLog: {}, opOrder: [], pending: {}, waves: {},
  }));
  let reads = 0;
  let t = 1_000_000;
  const sent = [];
  const kick = createIdleLaneKick({
    rootDir: home,
    baseHome: home,
    teams: () => reg,
    listAgents: async () => [ag("LA", "lead", "art"), ag("LB", "lead", "bug")],
    armedOwners: async () => new Set(),
    openNeedsYou: () => false,
    openWork: (_team, laneId) => laneId === "art"
      ? [
          { text: "deliver-1", workId: "w1", kind: "deliver" },
          { text: "deliver-2", workId: "w2", kind: "deliver" },
          { text: "maint-ok", workId: "w3", kind: "deliver" },
        ]
      : [
          { text: "deliver-b1", workId: "w1", kind: "deliver" },
          { text: "deliver-b2", workId: "w2", kind: "deliver" },
        ],
    readState: (opts) => { reads += 1; return readSchedulerState(opts); },
    send: async (id, text) => sent.push({ id, text }),
    log: () => {},
    now: () => t,
  });
  await kick.tick();
  assert.equal(reads, 0, "no gate check runs while leads are not yet idle long enough");
  t += 11 * MIN;
  const r = await kick.tick();
  assert.deepEqual(r, [{ lane: "art", action: "kick", item: "maint-ok" }]);
  assert.equal(reads, 1, "expected exactly 1 scheduler state read across 5 gate checks in one tick");
  assert.equal(sent[0].id, "LA");

  // Corrupt state.json on the next tick: re-read once for the new tick and fail closed without per-item re-reads.
  fs.writeFileSync(statePath, "{corrupt");
  t += 11 * MIN;
  assert.deepEqual(await kick.tick(), []);
  assert.equal(reads, 2, "expected 1 fresh read on the next tick even when state.json is corrupt");
});

test("openPlanBlocks (idea-1233): a LANDED/DONE/MERGED line and a hyphenated board-open token are not open blocks", () => {
  const md = [
    "- M1 LANDED abc123 board-open -> raid_prep fix",
    "- M2 DONE: was open",
    "- M3 merged, todo cleanup",
    "- M4 board-open -> raid_prep fix",
    "- M5 reopen path",
    "- M6 still open",
    "- M7 not-started",
  ].join("\n");
  assert.deepEqual(openPlanBlocks(md), ["plan block M6"]);
});

test("openPlanBlocks (idea-1233): the first state word after the block id decides", () => {
  const md = [
    "- M1 LANDED abc123 board-open -> raid_prep fix",
    "- M2 open: update docs once X landed",
    "- M3 not done, still running",
    "- M4 queued after X merged",
    "- M5 not merged yet, open",
    "- M6 not landed, todo",
    "- M7 open until the tests pass",
  ].join("\n");
  assert.deepEqual(openPlanBlocks(md), ["plan block M2", "plan block M3", "plan block M4", "plan block M5", "plan block M6", "plan block M7"]);
});

for (const [name, worker] of [
  ["a Review spawned by the lead with no lane labels", { id: "R", labels: { role: "review", "vs.parent": "L" }, status: "running" }],
  ["a worker from the lead's predecessor, tagged with this lane", { id: "W", labels: { role: "worker", team: "vs", lane: "bug", "vs.parent": "OLD" }, status: "running" }],
]) {
  test(`idea-2871: ${name} keeps the lane from going idle`, async () => {
    const s = setup({ agents: [ag("L", "lead", "bug"), worker] });
    await s.kick.tick();
    s.advance(30 * MIN);
    await s.kick.tick();
    assert.equal(s.sent.length, 0);
  });
}

test("idea-2871: a worker labelled with a lane's code does not hold the lane", async () => {
  const teams = [{ id: "vs", name: "VS", lanes: [{ id: "vs", hub: true }, { id: "bug-chaser", code: "bug" }] }];
  const worker = { id: "W", labels: { role: "worker", team: "vs", lane: "bug" }, status: "running" };
  const s = setup({ deps: { teams: () => teams }, agents: [ag("L", "lead", "bug-chaser"), worker] });
  await s.kick.tick();
  s.advance(30 * MIN);
  await s.kick.tick();
  assert.equal(s.sent.length, 1);
});

test("idea-2871: team and lane labels with stray whitespace still hold their lane", async () => {
  const teams = [{ id: "vs", name: "VS", lanes: [{ id: "vs", hub: true }, { id: "bug-chaser" }] }];
  const worker = { id: "W", labels: { role: "worker", team: " vs ", lane: " bug-chaser " }, status: "running" };
  const s = setup({ deps: { teams: () => teams }, agents: [ag("L", "lead", "bug-chaser"), worker] });
  await s.kick.tick();
  s.advance(30 * MIN);
  await s.kick.tick();
  assert.equal(s.sent.length, 0);
});

test("idea-2871: a lane-labelled worker with no team does not hide another squad's lane of that name", async () => {
  const worker = { id: "W", labels: { role: "worker", lane: "bug" }, status: "running" };
  const s = setup({ agents: [ag("L", "lead", "bug"), worker] });
  await s.kick.tick();
  s.advance(30 * MIN);
  await s.kick.tick();
  assert.equal(s.sent.length, 1);
});

test("idea-2871: an errored or finished worker does not hide an idle lane", async () => {
  const done = (id, status) => ({ id, labels: { role: "worker", team: "vs", lane: "bug", "vs.parent": "L" }, status });
  const s = setup({ agents: [ag("L", "lead", "bug"), done("W1", "error"), done("W2", "idle"), done("W3", "closed")] });
  await s.kick.tick();
  s.advance(30 * MIN);
  await s.kick.tick();
  assert.equal(s.sent.length, 1);
});

test("openPlanBlocks (idea-1233): 'not yet landed/merged/done' is no state word", () => {
  const md = ["- N1 not yet landed, still running", "- N2 not yet merged todo", "- N3 not yet done; open"].join("\n");
  assert.deepEqual(openPlanBlocks(md), ["plan block N1", "plan block N2", "plan block N3"]);
});

test("runningLaneWorkers (idea-2871): a whitespace-only team or lane label counts as no label", async () => {
  const { safeSegment } = await import("../server/lead-handoff.mjs");
  const mk = (labels) => ({ id: "w1", role: "worker", status: "running", labels });
  const target = { id: "lead1" };
  const blankTeam = safeSegment("   ");
  assert.equal(runningLaneWorkers([mk({ team: "   ", lane: "solid" })], target, blankTeam, "solid").length, 0);
  assert.equal(runningLaneWorkers([mk({ team: "t", lane: "   " })], target, "t", safeSegment("   ")).length, 0);
  assert.equal(runningLaneWorkers([mk({ team: "t", lane: "solid" })], target, "t", "solid").length, 1);
});

test("idle kick checks persisted work origins before choosing a card, plan or unit", async () => {
  const { agentWakeFields } = await import("../server/wake-origin.mjs");
  for (const actor of [null, { id: "r", role: "worker", profile: "Review" }, { id: "b", role: "brainstorm", modeId: "ask" }]) {
    const denied = agentWakeFields(actor);
    const s = setup({ deps: { openWork: () => [
      { text: "idea-1", ...denied }, { text: "plan block Z1", ...denied }, { text: "unit", unit: denied },
      { text: "allowed", ...agentWakeFields({ id: "lead", role: "lead" }) },
    ] } });
    await s.kick.tick();
    s.advance(11 * MIN);
    await s.kick.tick();
    assert.deepEqual(s.sent, [{ id: "L", text: kickText("allowed") }]);
  }
});

test("idle work reload checks card and exact brief revision independently", async () => {
  const { briefOriginPath } = await import("../server/brief-origin.mjs");
  const { agentWakeFields } = await import("../server/wake-origin.mjs");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-")); dirs.push(home);
  const file = path.join(home, "docs", "brainstorm", "bug.md");
  const text = "- Z1 open\n";
  const stamp = briefOriginPath(file, text, home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(stamp), { recursive: true });
  fs.writeFileSync(file, text);
  fs.writeFileSync(stamp, JSON.stringify(agentWakeFields({ id: "buddy", role: "brainstorm", modeId: "ask" })));
  fs.writeFileSync(path.join(home, "inbox.json"), JSON.stringify([
    { id: "idea-1", title: "unknown", teamId: "vs", laneId: "bug", ...agentWakeFields(null) },
    { id: "idea-2", title: "restricted", teamId: "vs", laneId: "bug", status: "accepted",
      ...agentWakeFields({ id: "r", role: "worker", profile: "Review" }) },
  ]));
  const read = () => laneOpenWork({ teamId: "vs", laneId: "bug", rootDir: home, baseHome: home });
  assert.deepEqual(await read(), []);
  fs.writeFileSync(file, "- Z2 open\n");
  assert.deepEqual(await read(), ["plan block Z2"]);
});

test("openSpecBlocks (idea-4525): ignores narrative rule bullets and accepts state fields and block headings", () => {
  const s10Rule = "- S10 runs on the forge (Linux) ONLY via `tools/run_godot.sh s10 --seed N ...` (queues through the vs slot pool; ... never cancel/retry a queued run; ...)";
  const r12Rule = "- R12: worker prompts open with `cd <abs worktree> || exit; pwd`; no reset/checkout/stash/clean in the shared main checkout.";
  const md = [
    "# Economy Balance",
    "",
    "## Rules",
    s10Rule,
    r12Rule,
    "- S10: runs on the forge ONLY via `tools/run_godot.sh` (queues through pool; never retry a queued run)",
    "- S11: todo calibrate",
    "- **S12**: pending review",
    "- **S13** open slice",
    "- S14 — running",
    "- S15 - in progress",
    "- S16 | queued",
    "- S17-RUNS: todo not a separator",
    "- S18: open with `cd /tmp`",
    "- S19: queued through the pool",
    "- S20: long description here. Not started.",
    "- S21: long description here. Status: todo.",
    "- S22: long description **pending** notes",
    "- S23: long description `queued` notes",
    "- S24: done. Status: todo.",
    "- S25: **DONE (merged 2956ae9f)** still going",
    "- S26: long description (open)",
    "- S27: **open with caution**",
    "- S28: not yet done",
    "",
    "## In flight",
    "- B1 running narrative description ok",
    "- R12: worker prompts open with `cd <abs worktree> || exit; pwd`; no reset/checkout/stash/clean in the shared main checkout.",
    "",
    "## Units",
    "- U1 (this): layout spec format + first spec. Plain JSON, one file per screen under `docs/lanes/drawing-board/specs/`, validated by `src/wireframeSpec.ts`.",
    "- U2: canvas UI (reuse `Bbox`/`Point` from `src/darkroomAnnotate.ts`). Not started.",
    "- U3: mockup-vs-built diff + @blueprint link (`src/BlueprintView.tsx`). Not started.",
    "",
    "## Blocks",
    "- K4 notes before pending",
    "",
    "## Plan",
    "- P2 some notes then pending",
    "",
    "## Accepted residuals",
    "- R13 rule note saying queued later in the line",
  ].join("\n");
  assert.deepEqual(openSpecBlocks(md), [
    "spec block S11",
    "spec block S12",
    "spec block S13",
    "spec block S14",
    "spec block S15",
    "spec block S16",
    "spec block S20",
    "spec block S21",
    "spec block S22",
    "spec block S23",
    "spec block S26",
    "spec block B1",
    "spec block U2",
    "spec block U3",
    "spec block K4",
    "spec block P2",
  ]);
  // Brainstorm-brief openPlanBlocks behavior stays unchanged on the same rule line.
  assert.deepEqual(openPlanBlocks(s10Rule), ["plan block S10"]);
});

test("openSpecBlocks (idea-4525): trailing status works even without a block heading", () => {
  const md = [
    "- U2: canvas UI (reuse `Bbox`/`Point` from `src/darkroomAnnotate.ts`). Not started.",
    "- U3: mockup-vs-built diff + @blueprint link (`src/BlueprintView.tsx`). Not started.",
    "- U4: already shipped. **Not started.**",
    "- U5: already shipped. Status: todo.",
    "- U6: already shipped. Status: done.",
    "- U7: already shipped. Blocked.",
  ].join("\n");
  let held = 0;
  assert.deepEqual(openSpecBlocks(md, () => { held++; }), [
    "spec block U2",
    "spec block U3",
    "spec block U4",
    "spec block U5",
  ]);
  assert.equal(held, 1);
});

test("openSpecBlocks (idea-4525): sweep every docs/lanes/*/SPEC.md without crashing", (t) => {
  const lanesDir = path.join(process.cwd(), "docs", "lanes");
  const hits = [];
  for (const entry of fs.readdirSync(lanesDir).sort()) {
    const specPath = path.join(lanesDir, entry, "SPEC.md");
    if (!fs.existsSync(specPath)) continue;
    const text = fs.readFileSync(specPath, "utf8");
    const tasksPath = path.join(lanesDir, entry, "TASKS.json");
    const units = fs.existsSync(tasksPath)
      ? (JSON.parse(fs.readFileSync(tasksPath, "utf8")).units ?? [])
      : [];
    const found = openSpecBlocks(text, undefined, units);
    hits.push(`${entry}: ${found.length ? found.join(", ") : "(none)"}`);
  }
  t.diagnostic(`SPEC sweep (${hits.length} files):\n  ${hits.join("\n  ")}`);
  assert.ok(hits.length > 0);
});

test("openSpecBlocks (idea-4525): suppresses blocks matched by closed TASKS units when no open unit matches", () => {
  const md = [
    "- S10: todo spec",
    "- S1: todo check whole token",
    "- S11: todo done unit",
    "- S12: todo superseded unit",
    "- S13: todo dropped unit",
    "- S14: todo mixed open and blocked",
    "- S15: todo partial id only",
  ].join("\n");
  const units = [
    { id: "ECO-T5-S10-SPEC", status: "blocked" },
    { id: "ECO-T5-S10-RUNS", status: "blocked" },
    { id: "eco_s11_impl", status: "done" },
    { id: "ECO-S12", status: "superseded" },
    { id: "ECO-S13-OLD", status: "dropped" },
    { id: "ECO-S14-A", status: "blocked" },
    { id: "ECO-S14-B", status: "todo" },
    { id: "ECO-S150-SPEC", status: "blocked" },
  ];
  assert.deepEqual(openSpecBlocks(md, undefined, units), [
    "spec block S1",
    "spec block S14",
    "spec block S15",
  ]);
});

test("laneOpenWork (idea-4525): includeSpec drops S10 rule line and suppresses blocked TASKS matches", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-spec-"));
  dirs.push(home);
  fs.mkdirSync(path.join(home, "docs", "lanes", "eco"), { recursive: true });
  fs.writeFileSync(path.join(home, "docs", "lanes", "eco", "SPEC.md"), [
    "# ECO",
    "- S10 runs on the forge (Linux) ONLY via `tools/run_godot.sh s10 --seed N ...` (queues through the vs slot pool; ... never cancel/retry a queued run; ...)",
    "- S11: todo open block",
    "- S12: todo closed by tasks",
  ].join("\n"));
  fs.writeFileSync(path.join(home, "docs", "lanes", "eco", "TASKS.json"), JSON.stringify({
    units: [{ id: "ECO-T5-S12-SPEC", status: "blocked" }],
  }));
  const items = await laneOpenWork({
    teamId: "vs", laneId: "eco", rootDir: home, baseHome: home,
    includeSpec: true, inbox: async () => [],
  });
  assert.deepEqual(items, ["spec block S11"]);
});

// ---- idea-4018: skip idle-lane nudges & escalations for leads drained for an open restart ---------------------------

function setupDrain({ lane = "bug", agents, units = [{ id: "u1", status: "todo", goal: "do work" }], openWork, startAt = Date.parse("2026-12-27T15:16:00Z") } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-4018-"));
  dirs.push(home);
  const teams = [{ id: "vs", name: "VS", paths: [home], lanes: [{ id: "vs", hub: true }, { id: "bug" }, { id: "art" }] }];
  const laneDir = path.join(home, "docs", "lanes", lane);
  fs.mkdirSync(laneDir, { recursive: true });
  if (units) fs.writeFileSync(path.join(laneDir, "TASKS.json"), JSON.stringify({ units }));
  let t = startAt;
  const sent = [];
  const logs = [];
  const results = [];
  const roster = agents ?? [ag("L", "lead", lane), ag("OV", "lead", "vs", { status: "running" })];
  const kick = createIdleLaneKick({
    rootDir: home,
    baseHome: home,
    env: {},
    teams: () => teams,
    listAgents: async () => roster,
    send: async (id, text) => { sent.push({ id, text, at: t }); },
    log: (e) => logs.push(e.text),
    now: () => t,
    armedOwners: async () => new Set(),
    openNeedsYou: () => false,
    cappedFamilies: () => [],
    ...(openWork ? { openWork } : {}),
  });
  const writeReq = (current) => {
    fs.writeFileSync(path.join(home, "restart-request.json"), JSON.stringify({ version: 1, current, history: [] }, null, 2));
  };
  const writeRestartResult = (stampMs, rec) => {
    const name = `restart-${new Date(stampMs).toISOString().replace(/[:.]/g, "-")}.json`;
    fs.writeFileSync(path.join(home, name), JSON.stringify(rec));
    return name;
  };
  const logTeam = (teamId, entry) => {
    const file = path.join(home, "teams", teamId, "log.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ ts: new Date(t).toISOString(), ...entry }) + "\n");
  };
  const runMins = async (mins) => {
    for (let i = 0; i < mins; i++) {
      results.push(...await kick.tick());
      t += MIN;
    }
  };
  return { home, sent, logs, results, roster, now: () => t, advance: (ms) => { t += ms; }, tick: () => kick.tick(), runMins, writeReq, writeRestartResult, logTeam };
}

test("idea-4018: drained lead with open restart request gets no nudge and no escalation; resumes as nudge 1 when done", async () => {
  const s = setupDrain();
  const start = s.now();
  s.writeReq({
    id: "rr-20261227151631-5a40",
    tip: "8f2108123",
    state: "draining",
    scope: "all",
    requestedAt: new Date(start).toISOString(),
    deadline: new Date(start + 180 * MIN).toISOString(),
    asked: { L: { team: "vs", lane: "bug", askedAt: new Date(start).toISOString() } },
    drained: { L: new Date(start + MIN).toISOString() },
  });
  await s.runMins(135);
  assert.deepEqual(s.sent, []);
  assert.deepEqual(s.logs, []);
  assert.deepEqual(s.results, []);

  // Restart finishes -> nudging resumes at nudge 1 (no escalation).
  s.writeReq({
    id: "rr-20261227151631-5a40",
    tip: "8f2108123",
    state: "done",
    scope: "all",
    requestedAt: new Date(start).toISOString(),
    deadline: new Date(start + 180 * MIN).toISOString(),
    asked: { L: { team: "vs", lane: "bug" } },
    drained: { L: new Date(start + MIN).toISOString() },
  });
  const resumed = await s.tick();
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].action, "kick");
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].id, "L");
  assert.equal(s.logs[0].includes("nudge=1"), true);
});

test("idea-4018: drain logged in team log before req.drained pauses ignored-nudge streak; resumes when restart-*.json completes", async () => {
  const s = setupDrain();
  const start = s.now();
  // Fire nudge 1 before draining.
  await s.runMins(11);
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].id, "L");
  assert.match(s.logs[0], /nudge=1/);

  // Open restart request (req.drained not yet populated) + lead logs drained restart for this tip.
  const reqAt = s.now();
  s.writeReq({
    id: "rr-20261227151631-5a40",
    tip: "8f2108123",
    state: "draining",
    scope: "all",
    requestedAt: new Date(reqAt).toISOString(),
    deadline: new Date(reqAt + 180 * MIN).toISOString(),
    asked: { L: { team: "vs", lane: "bug", askedAt: new Date(reqAt).toISOString() } },
    drained: {},
  });
  s.logTeam("vs", { agent: "L", type: "metric", text: "restart-feedback: drained restart 8f2108123" });

  await s.runMins(80);
  assert.equal(s.sent.length, 1, "no nudge 2 and no escalation while drained");
  assert.ok(!s.logs.some((l) => l.startsWith("idle-escalate")), "never escalated while drained");

  // Full restart record lands even before restart-request.json transitions to done -> nudge 2 fires, NOT escalation.
  s.writeRestartResult(s.now(), {
    startedAt: new Date(s.now() - MIN).toISOString(),
    finishedAt: new Date(s.now()).toISOString(),
    dryRun: false,
    ok: true,
    mode: "full",
    serverRestarted: true,
    runnerRestarted: true,
  });
  const resumed = await s.tick();
  assert.deepEqual(resumed.map((r) => r.action), ["kick"]);
  assert.equal(s.sent.length, 2);
  assert.equal(s.sent[1].id, "L");
  assert.match(s.logs[1], /nudge=2/);
  assert.ok(start < s.now());
});

test("idea-4018: non-drained lead in the same restart window is still nudged while drained lead is skipped", async () => {
  const s = setupDrain({
    agents: [ag("L1", "lead", "bug"), ag("L2", "lead", "art"), ag("OV", "lead", "vs", { status: "running" })],
  });
  const start = s.now();
  const artDir = path.join(s.home, "docs", "lanes", "art");
  fs.mkdirSync(artDir, { recursive: true });
  fs.writeFileSync(path.join(artDir, "TASKS.json"), JSON.stringify({ units: [{ id: "u2", status: "todo", goal: "art work" }] }));
  s.writeReq({
    id: "rr-20261227151631-5a40",
    tip: "8f2108123",
    state: "draining",
    scope: "all",
    requestedAt: new Date(start).toISOString(),
    deadline: new Date(start + 180 * MIN).toISOString(),
    asked: {
      L1: { team: "vs", lane: "bug", askedAt: new Date(start).toISOString() },
      L2: { team: "vs", lane: "art", askedAt: new Date(start).toISOString() },
    },
    drained: { L1: new Date(start).toISOString() },
  });
  await s.runMins(35);
  assert.ok(s.sent.every((m) => m.id === "L2"), `expected only L2 nudged, got ${JSON.stringify(s.sent)}`);
  assert.equal(s.sent.length, 2);
});

test("idea-4018: quietly auto-drained lead is still nudged; prompted-then-auto-drained lead is skipped", async () => {
  const quiet = setupDrain();
  const start = quiet.now();
  quiet.writeReq({
    id: "rr-quiet",
    tip: "8f2108123",
    state: "draining",
    scope: "all",
    requestedAt: new Date(start).toISOString(),
    deadline: new Date(start + 60 * MIN).toISOString(),
    asked: { L: { team: "vs", lane: "bug", auto: new Date(start).toISOString(), quiet: true } },
    drained: { L: new Date(start).toISOString() },
  });
  await quiet.runMins(12);
  assert.equal(quiet.sent.length, 1);

  const prompted = setupDrain();
  const pStart = prompted.now();
  prompted.writeReq({
    id: "rr-prompted",
    tip: "8f2108123",
    state: "draining",
    scope: "all",
    requestedAt: new Date(pStart).toISOString(),
    deadline: new Date(pStart + 60 * MIN).toISOString(),
    asked: { L: { team: "vs", lane: "bug", askedAt: new Date(pStart).toISOString(), auto: new Date(pStart + MIN).toISOString() } },
    drained: { L: new Date(pStart + MIN).toISOString() },
  });
  await prompted.runMins(35);
  assert.deepEqual(prompted.sent, []);
});

for (const [name, makeReq, extra] of [
  ["past deadline", (t) => ({
    id: "rr-expired", tip: "8f2108123", state: "draining", scope: "all",
    requestedAt: new Date(t - 40 * MIN).toISOString(),
    deadline: new Date(t - MIN).toISOString(),
    asked: { L: { team: "vs", lane: "bug" } },
    drained: { L: new Date(t - 35 * MIN).toISOString() },
  })],
  ["firing past 3h timeout", (t) => ({
    id: "rr-hung-fire", tip: "8f2108123", state: "firing", scope: "all",
    requestedAt: new Date(t - 200 * MIN).toISOString(),
    firedAt: new Date(t - 181 * MIN).toISOString(),
    deadline: new Date(t - 170 * MIN).toISOString(),
    asked: { L: { team: "vs", lane: "bug" } },
    drained: { L: new Date(t - 195 * MIN).toISOString() },
  })],
  ["stale beyond DONE_CHAIN_MAX_MS despite far deadline", (t) => ({
    id: "rr-stale", tip: "8f2108123", state: "draining", scope: "all",
    requestedAt: new Date(t - 25 * 60 * MIN).toISOString(),
    deadline: new Date(t + 60 * MIN).toISOString(),
    asked: { L: { team: "vs", lane: "bug" } },
    drained: { L: new Date(t - 24 * 60 * MIN).toISOString() },
  })],
  ["drained log for a different tip", (t) => ({
    id: "rr-other-tip", tip: "8f2108123", state: "draining", scope: "all",
    requestedAt: new Date(t).toISOString(),
    deadline: new Date(t + 60 * MIN).toISOString(),
    asked: { L: { team: "vs", lane: "bug" } },
    drained: {},
  }), (s) => s.logTeam("vs", { agent: "L", type: "metric", text: "restart-feedback: drained restart deadbeef" })],
  ["team-scoped request for a different team", (t) => ({
    id: "rr-other-team", tip: "8f2108123", state: "draining", scope: "team", team: "efi",
    requestedAt: new Date(t).toISOString(),
    deadline: new Date(t + 60 * MIN).toISOString(),
    asked: {},
    drained: { L: new Date(t).toISOString() },
  })],
]) {
  test(`idea-4018: stale/non-matching restart request (${name}) still nudges`, async () => {
    const s = setupDrain();
    s.writeReq(makeReq(s.now()));
    extra?.(s);
    await s.runMins(12);
    assert.equal(s.sent.length, 1);
    assert.equal(s.sent[0].id, "L");
  });
}

test("idea-4018: card kick and escalation are skipped while drained and resume after restart closes", async () => {
  const s = setupDrain({ units: null, openWork: () => [{ text: "idea-99 fix thing" }] });
  const start = s.now();
  s.writeReq({
    id: "rr-card",
    tip: "8f2108123",
    state: "draining",
    scope: "all",
    requestedAt: new Date(start).toISOString(),
    deadline: new Date(start + 60 * MIN).toISOString(),
    asked: { L: { team: "vs", lane: "bug" } },
    drained: { L: new Date(start).toISOString() },
  });
  await s.runMins(25);
  assert.deepEqual(s.sent, []);
  s.writeReq({
    id: "rr-card",
    tip: "8f2108123",
    state: "done",
    scope: "all",
    requestedAt: new Date(start).toISOString(),
    deadline: new Date(start + 60 * MIN).toISOString(),
    asked: { L: { team: "vs", lane: "bug" } },
    drained: { L: new Date(start).toISOString() },
  });
  const resumed = await s.tick();
  assert.deepEqual(resumed.map((r) => r.action), ["kick"]);
  assert.equal(s.sent[0].id, "L");
});

test("idea-4018: direct vs restart deferral pauses nudging for drained named lead until window expires", async () => {
  const s = setupDrain();
  const defAt = s.now();
  s.writeRestartResult(defAt, {
    startedAt: new Date(defAt - MIN).toISOString(),
    finishedAt: new Date(defAt).toISOString(),
    dryRun: false,
    ok: false,
    errors: [],
    deferred: {
      held: 1,
      heldAgents: ["w1"],
      leads: [{ team: "vs", lane: "bug", leadId: "L", heldAgents: ["w1"] }],
      unresolved: [],
    },
  });
  s.logTeam("vs", { agent: "L", type: "metric", text: "restart-feedback: drained restart" });
  await s.runMins(25);
  assert.deepEqual(s.sent, []);
  // Advance past the 30-min DRAIN_WINDOW_MS -> nudging resumes.
  await s.runMins(10);
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].id, "L");
});

// ---- idea-4484 / idea-4587: parked cards & landing-pending tips ----------------------------------------------------

function setupIdleKick({ lane = "bug", hubLane = "vs", agents, tasks = [], inbox = [], hubLog = [], watches = null, startAt = Date.parse("2026-12-31T15:00:00Z"), deps = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-4484-"));
  dirs.push(home);
  const teams = [{ id: "vs", name: "VS", paths: [home], lanes: [{ id: hubLane, hub: true }, { id: lane }] }];
  const write = (rel, val) => {
    const p = path.join(home, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof val === "string" ? val : JSON.stringify(val));
  };
  write("teams.json", { teams });
  if (tasks) write(`docs/lanes/${lane}/TASKS.json`, { units: tasks });
  if (inbox) write("inbox.json", inbox);
  if (hubLog.length) write(`logs/vs--${hubLane}.jsonl`, hubLog.map((e) => JSON.stringify(e)).join("\n") + "\n");
  if (watches) write("watches.json", watches);
  let t = startAt;
  const sent = [];
  const logs = [];
  const roster = agents ?? [ag("L", "lead", lane), ag("OV", "lead", hubLane, { status: "running" })];
  const kick = createIdleLaneKick({
    rootDir: home,
    baseHome: home,
    env: { VS_QUIET_HOURS: "off" },
    teams: () => teams,
    listAgents: async () => roster,
    send: async (id, text) => { sent.push({ id, text }); },
    log: (e) => logs.push(e.text),
    now: () => t,
    openNeedsYou: () => false,
    cappedFamilies: () => [],
    ...deps,
  });
  return {
    home, write, roster, sent, logs,
    now: () => t,
    advance: (ms) => { t += ms; },
    tick: () => kick.tick(),
    readInbox: () => JSON.parse(fs.readFileSync(path.join(home, "inbox.json"), "utf8")),
  };
}

test("idea-4484/4587: parked cards (without parkedAt, with parkedAt, or future parkUntil) are skipped and never called untriaged", async () => {
  const startAt = Date.parse("2026-12-31T15:00:00Z");
  const s = setupIdleKick({
    startAt,
    inbox: [
      { id: "idea-4122", title: "No parkedAt", teamId: "vs", laneId: "bug", status: "parked" },
      { id: "idea-4283", title: "With parkedAt", teamId: "vs", laneId: "bug", status: "parked", parkedAt: "2026-12-30T10:00:00Z" },
      { id: "idea-4292", title: "Future parkUntil", teamId: "vs", laneId: "bug", status: "parked", parkUntil: "2027-01-05" },
    ],
  });
  assert.deepEqual(await laneOpenWork({ teamId: "vs", laneId: "bug", rootDir: s.home, baseHome: s.home, nowMs: startAt }), []);
  await s.tick();
  s.advance(11 * MIN);
  assert.deepEqual(await s.tick(), []);
  assert.deepEqual(s.sent, []);
});

test("idea-4484/4587: parked cards become eligible once parkUntil has passed (YYYY-MM-DD and ISO) without untriaged hint", async () => {
  const nowMs = Date.parse("2026-12-31T15:00:00Z");
  const s = setupIdleKick({
    startAt: nowMs,
    inbox: [
      { id: "idea-5001", title: "Past date", teamId: "vs", laneId: "bug", status: "parked", parkUntil: "2026-12-31" },
      { id: "idea-5002", title: "Past iso", teamId: "vs", laneId: "bug", status: "parked", parkUntil: "2026-12-31T14:59:59Z" },
      { id: "idea-5003", title: "Future iso", teamId: "vs", laneId: "bug", status: "parked", parkUntil: "2026-12-31T15:00:01Z" },
    ],
  });
  const items = await laneOpenWork({ teamId: "vs", laneId: "bug", rootDir: s.home, baseHome: s.home, nowMs });
  assert.deepEqual(items, ["idea-5001 Past date", "idea-5002 Past iso"]);

  await s.tick();
  s.advance(11 * MIN);
  const res = await s.tick();
  assert.deepEqual(res, [{ lane: "bug", action: "kick", item: "idea-5001 Past date" }]);
  assert.doesNotMatch(s.sent[0].text, /untriaged|--park/i);
});

test("idea-4484: TASKS blocked unit with reviewed tip skips linked accepted card without mutating inbox; veto words do not skip", async () => {
  const nowMs = Date.parse("2026-12-31T15:00:00Z");
  const inbox = [
    { id: "idea-6001", title: "Reviewed commit tip", teamId: "vs", laneId: "bug", status: "accepted" },
    { id: "idea-6002", title: "Sent Hub await land", teamId: "vs", laneId: "bug", status: "accepted" },
    { id: "idea-6003", title: "Vetoed HOLD", teamId: "vs", laneId: "bug", status: "accepted" },
    { id: "idea-6004", title: "Vetoed FAIL", teamId: "vs", laneId: "bug", status: "accepted" },
    { id: "idea-6005", title: "Vetoed PARKED", teamId: "vs", laneId: "bug", status: "accepted" },
    { id: "idea-6006", title: "Unrelated open card", teamId: "vs", laneId: "bug", status: "accepted" },
  ];
  const s = setupIdleKick({
    startAt: nowMs,
    inbox,
    tasks: [
      { id: "u-6001", status: "blocked", commit: "6aa36df19", goal: "idea-6001 Opus PASS 0/0/1" },
      { id: "u-6002", status: "blocked", goal: "Sent Hub abc1234. Archive idea-6002 on land." },
      { id: "u-6003", status: "blocked", commit: "1111111", goal: "idea-6003 PASS, HOLD" },
      { id: "u-6004", status: "blocked", commit: "2222222", goal: "idea-6004 FAIL review" },
      { id: "u-6005", status: "blocked", goal: "Sent Hub abc1234 idea-6005", reason: "PARKED after review" },
    ],
  });
  const items = await laneOpenWork({ teamId: "vs", laneId: "bug", rootDir: s.home, baseHome: s.home, nowMs });
  assert.deepEqual(items, [
    "idea-6003 Vetoed HOLD",
    "idea-6004 Vetoed FAIL",
    "idea-6005 Vetoed PARKED",
    "idea-6006 Unrelated open card",
  ]);
  // inbox.json is kept untouched until land.
  assert.deepEqual(s.readInbox().map((c) => [c.id, c.status]), inbox.map((c) => [c.id, c.status]));
});

test("idea-4484: Hub log Queued entry skips accepted card even when card.updatedAt > queuedTs, and matches unit branch/commit", async () => {
  const queuedTs = "2026-12-31T14:00:00.000Z";
  const updatedAfter = "2026-12-31T14:30:00.000Z";
  const nowMs = Date.parse("2026-12-31T15:00:00Z");
  const hubLog = [
    {
      ts: queuedTs,
      type: "decision",
      text: "Queued (@desk on 676ff7443050): idea-4469+4471 (desk-decision-slot-integrated @ 6aa36df19cdc, Opus PASS 0/0/3 rn-802f19a03c0a, lands next)",
    },
    {
      ts: queuedTs,
      type: "decision",
      text: "Queued (@bug): fix-branch-xyz @ deadbeef123 (lands next)",
    },
  ];
  const parsed = queuedTipsFromHubLogText(hubLog.map((e) => JSON.stringify(e)).join("\n"), nowMs);
  assert.equal(parsed.activeIdeas.has("idea-4469"), true);
  assert.equal(parsed.activeIdeas.has("idea-4471"), true);
  assert.equal(parsed.tokenActive("fix-branch-xyz"), true);
  assert.equal(parsed.tokenActive("deadbeef123"), true);

  const s = setupIdleKick({
    startAt: nowMs,
    hubLog,
    tasks: [
      { id: "u-linked", status: "blocked", branch: "fix-branch-xyz", commit: "deadbeef123", goal: "Links idea-4480" },
    ],
    inbox: [
      { id: "idea-4469", title: "Desk slot", teamId: "vs", laneId: "bug", status: "accepted", updatedAt: updatedAfter },
      { id: "idea-4471", title: "Chained tip", teamId: "vs", laneId: "bug", status: "accepted", updatedAt: updatedAfter },
      { id: "idea-4480", title: "Linked via unit branch", teamId: "vs", laneId: "bug", status: "accepted", updatedAt: updatedAfter },
      { id: "idea-4481", title: "Direct branch card", teamId: "vs", laneId: "bug", status: "accepted", branch: "fix-branch-xyz" },
      { id: "idea-4490", title: "Free card", teamId: "vs", laneId: "bug", status: "accepted" },
    ],
  });
  const items = await laneOpenWork({ teamId: "vs", laneId: "bug", rootDir: s.home, baseHome: s.home, hubLaneId: "vs", nowMs });
  assert.deepEqual(items, ["idea-4490 Free card"]);
  assert.equal(s.readInbox().find((c) => c.id === "idea-4469").status, "accepted");
});

for (const releaseWord of ["landed", "deferred", "pushed", "dropped"]) {
  test(`idea-4484: later Hub log ${releaseWord} entry releases the queued hold`, async () => {
    const nowMs = Date.parse("2026-12-31T15:00:00Z");
    const hubLog = [
      { ts: "2026-12-31T14:00:00.000Z", type: "decision", text: "Queued (@bug): idea-4469 (desk-slot @ 6aa36df19cdc)" },
      { ts: "2026-12-31T14:30:00.000Z", type: "done", text: `idea-4469 ${releaseWord}` },
    ];
    const s = setupIdleKick({
      startAt: nowMs,
      hubLog,
      inbox: [{ id: "idea-4469", title: "Desk slot", teamId: "vs", laneId: "bug", status: "accepted" }],
    });
    const items = await laneOpenWork({ teamId: "vs", laneId: "bug", rootDir: s.home, baseHome: s.home, hubLaneId: "vs", nowMs });
    assert.deepEqual(items, ["idea-4469 Desk slot"]);
  });
}

for (const [label, mutate] of [
  ["Hub logs Queued", (s) => s.write("logs/vs--vs.jsonl", JSON.stringify({
    ts: new Date(s.now()).toISOString(),
    type: "decision",
    text: "Queued (@bug): idea-7001 (fix-7001 @ abc123456, PASS)",
  }) + "\n")],
  ["TASKS unit becomes landing-pending", (s) => s.write("docs/lanes/bug/TASKS.json", {
    units: [{ id: "u-7001", status: "blocked", commit: "abc123456", goal: "idea-7001 PASS 0/0/0" }],
  })],
]) {
  test(`idea-4484: dispatch-time recheck skips cached card after ${label}`, async () => {
    const s = setupIdleKick({
      inbox: [{ id: "idea-7001", title: "Cached open card", teamId: "vs", laneId: "bug", status: "accepted" }],
      deps: { workTtlMs: 60 * MIN },
    });
    await s.tick(); // caches idea-7001 as open
    mutate(s);
    s.advance(11 * MIN);
    assert.deepEqual(await s.tick(), []);
    assert.deepEqual(s.sent, []);
  });
}

// ---- idea-4579: watch/worker-aware per-candidate idle recovery -----------------------------------------------------

test("idea-4579: armedWatchItems returns still-waiting items keyed by owner", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-wi-"));
  dirs.push(home);
  fs.writeFileSync(path.join(home, "watches.json"), JSON.stringify({
    sets: [
      { owner: "L", items: [{ kind: "agent", ref: "W1", state: "waiting" }, { kind: "suite", ref: "s1", state: "stalled" }] },
      { owner: "L2", cancelledAt: "2026-12-31T14:00:00Z", items: [{ kind: "agent", ref: "W2", state: "waiting" }] },
      { owner: "L3", firedAt: "2026-12-31T14:00:00Z", items: [{ kind: "agent", ref: "W3", state: "waiting" }] },
    ],
  }));
  const map = await armedWatchItems(home, [{ id: "W1", status: "running" }]);
  assert.deepEqual([...map.keys()], ["L"]);
  assert.deepEqual(map.get("L"), [{ kind: "agent", ref: "W1", state: "waiting" }]);
});

for (const [mapping, workerExtra, unitAExtra] of [
  ["agentId", {}, { agentId: "W1" }],
  ["labels.unit", { labels: { role: "worker", team: "vs", lane: "bug", unit: "unit-a" } }, {}],
  ["labels.branch", { labels: { role: "worker", team: "vs", lane: "bug", branch: "feat-a" } }, { branch: "feat-a" }],
]) {
  test(`idea-4579: armed agent watch on unit A (via ${mapping}) does not block safe independent unit B`, async () => {
    const s = setupIdleKick({
      agents: [
        ag("L", "lead", "bug"),
        ag("OV", "lead", "vs", { status: "running" }),
        ag("W1", "worker", "bug", { status: "running", ...workerExtra }),
      ],
      tasks: [
        { id: "unit-a", status: "running", goal: "Active unit A", ...unitAExtra },
        { id: "unit-b", status: "todo", goal: "Independent unit B" },
      ],
      watches: { sets: [{ owner: "L", items: [{ kind: "agent", ref: "W1", state: "waiting" }] }] },
    });
    await s.tick();
    s.advance(11 * MIN);
    const res = await s.tick();
    assert.equal(res.length, 1);
    assert.equal(res[0].action, "kick");
    assert.match(res[0].item, /^unit-b:/);
    assert.equal(s.sent.length, 1);
    assert.equal(s.sent[0].id, "L");
    assert.match(s.sent[0].text, /unit-b:/);
    assert.doesNotMatch(s.sent[0].text, /unit-a:/);
  });
}

for (const [reason, tasks] of [
  ["direct dependsOn", [
    { id: "unit-a", status: "running", agentId: "W1" },
    { id: "unit-b", status: "todo", dependsOn: ["unit-a"] },
  ]],
  ["transitive dependsOn", [
    { id: "unit-a", status: "running", agentId: "W1" },
    { id: "unit-b", status: "blocked", dependsOn: ["unit-a"] },
    { id: "unit-c", status: "todo", dependsOn: ["unit-b"] },
  ]],
  ["overlapping files", [
    { id: "unit-a", status: "running", agentId: "W1", files: ["./server/foo.mjs"] },
    { id: "unit-b", status: "todo", files: ["server/foo.mjs", "server/bar.mjs"] },
  ]],
  ["shared branch", [
    { id: "unit-a", status: "running", agentId: "W1", branch: "bug-shared" },
    { id: "unit-b", status: "todo", branch: "bug-shared" },
  ]],
]) {
  test(`idea-4579: armed agent watch on unit A blocks dependent/conflicting unit (${reason})`, async () => {
    const s = setupIdleKick({
      agents: [
        ag("L", "lead", "bug"),
        ag("OV", "lead", "vs", { status: "running" }),
        ag("W1", "worker", "bug", { status: "running" }),
      ],
      tasks,
      watches: { sets: [{ owner: "L", items: [{ kind: "agent", ref: "W1", state: "waiting" }] }] },
    });
    await s.tick();
    s.advance(20 * MIN);
    assert.deepEqual(await s.tick(), []);
    assert.deepEqual(s.sent, []);
  });
}

test("idea-4579: running worker on unit A (no watch) kicks independent B and blocks dependent C", async () => {
  const s = setupIdleKick({
    agents: [
      ag("L", "lead", "bug"),
      ag("OV", "lead", "vs", { status: "running" }),
      ag("W1", "worker", "bug", { status: "running" }),
    ],
    tasks: [
      { id: "unit-a", status: "running", agentId: "W1", files: ["server/a.mjs"], goal: "Active A" },
      { id: "unit-c", status: "todo", dependsOn: ["unit-a"], goal: "Dependent C" },
      { id: "unit-b", status: "todo", files: ["server/b.mjs"], goal: "Independent B" },
    ],
  });
  await s.tick();
  s.advance(11 * MIN);
  const res = await s.tick();
  assert.equal(res.length, 1);
  assert.match(res[0].item, /^unit-b:/);
  assert.doesNotMatch(s.sent[0].text, /unit-c:|unit-a:/);
});

for (const [label, watches, tasks] of [
  ["suite watch", { sets: [{ owner: "L", items: [{ kind: "suite", ref: "full", state: "waiting" }] }] }, [
    { id: "unit-a", status: "running", agentId: "W1" },
    { id: "unit-b", status: "todo" },
  ]],
  ["restart watch", { sets: [{ owner: "L", items: [{ kind: "restart", ref: "rr-1", state: "waiting" }] }] }, [
    { id: "unit-a", status: "running", agentId: "W1" },
    { id: "unit-b", status: "todo" },
  ]],
  ["unmapped agent watch", { sets: [{ owner: "L", items: [{ kind: "agent", ref: "W-unknown", state: "waiting" }] }] }, [
    { id: "unit-b", status: "todo" },
  ]],
]) {
  test(`idea-4579: ${label} stays lane-wide and blocks unit B`, async () => {
    const s = setupIdleKick({
      agents: [
        ag("L", "lead", "bug"),
        ag("OV", "lead", "vs", { status: "running" }),
        ag("W1", "worker", "bug", { status: "running" }),
      ],
      tasks,
      watches,
    });
    await s.tick();
    s.advance(20 * MIN);
    assert.deepEqual(await s.tick(), []);
    assert.deepEqual(s.sent, []);
  });
}

test("idea-4579: non-unit candidates (inbox cards and plan blocks) wait while an active watch/worker is present", async () => {
  const s = setupIdleKick({
    agents: [
      ag("L", "lead", "bug"),
      ag("OV", "lead", "vs", { status: "running" }),
      ag("W1", "worker", "bug", { status: "running" }),
    ],
    tasks: [{ id: "unit-a", status: "running", agentId: "W1" }],
    inbox: [{ id: "idea-9001", title: "Accepted card", teamId: "vs", laneId: "bug", status: "accepted" }],
    watches: { sets: [{ owner: "L", items: [{ kind: "agent", ref: "W1", state: "waiting" }] }] },
  });
  s.write("docs/brainstorm/bug.md", "- P1 todo\n");
  await s.tick();
  s.advance(20 * MIN);
  assert.deepEqual(await s.tick(), []);
  assert.deepEqual(s.sent, []);
});

test("idea-4579: injected armedOwners stub stays lane-wide for backwards compatibility", async () => {
  const s = setupIdleKick({
    tasks: [{ id: "unit-b", status: "todo" }],
    deps: { armedOwners: async () => new Set(["L"]) },
  });
  await s.tick();
  s.advance(20 * MIN);
  assert.deepEqual(await s.tick(), []);
  assert.deepEqual(s.sent, []);
});

// ---- Grok Bug1517 repair: H1 / M1 / M2 / M3 / L2 / L4 --------------------------------------------------------------

test("idea-4484 (H1/M3): idea-id release clears tokens from that queued line so linked TASKS unit cards reopen", async () => {
  const nowMs = Date.parse("2026-12-31T15:00:00Z");
  const hubLog = [
    { ts: "2026-12-31T14:00:00.000Z", type: "decision", text: "Queued (@bug): idea-4469 (desk-slot-branch @ 6aa36df19cdc)" },
    { ts: "2026-12-31T14:30:00.000Z", type: "done", text: "idea-4469 landed" },
  ];
  const parsed = queuedTipsFromHubLogText(hubLog.map((e) => JSON.stringify(e)).join("\n"), nowMs);
  assert.equal(parsed.activeIdeas.has("idea-4469"), false);
  assert.equal(parsed.tokenActive("desk-slot-branch"), false);
  assert.equal(parsed.tokenActive("6aa36df19cdc"), false);
  assert.equal(parsed.tokenActive("6aa36df"), false);

  for (const status of ["blocked", "done"]) {
    const s = setupIdleKick({
      startAt: nowMs,
      hubLog,
      tasks: [{ id: "u-4469", status, branch: "desk-slot-branch", commit: "6aa36df19cdc", goal: "Links idea-4469" }],
      inbox: [
        { id: "idea-4469", title: "Desk slot", teamId: "vs", laneId: "bug", status: "accepted" },
        { id: "idea-4470", title: "Direct branch card", teamId: "vs", laneId: "bug", status: "accepted", branch: "desk-slot-branch", commit: "6aa36df" },
      ],
    });
    const items = await laneOpenWork({ teamId: "vs", laneId: "bug", rootDir: s.home, baseHome: s.home, hubLaneId: "vs", nowMs });
    assert.deepEqual(items, ["idea-4469 Desk slot", "idea-4470 Direct branch card"], `expected open with ${status} unit`);
  }

  // Multi-idea queued line: releasing one idea id clears that queued line's tokens while leaving the other idea id active.
  const multiLog = [
    { ts: "2026-12-31T14:00:00.000Z", type: "decision", text: "Queued (@desk): idea-4469+4471 (desk-multi-branch @ 7bb47ae20ded)" },
    { ts: "2026-12-31T14:30:00.000Z", type: "done", text: "idea-4469 landed" },
  ];
  const multi = queuedTipsFromHubLogText(multiLog.map((e) => JSON.stringify(e)).join("\n"), nowMs);
  assert.equal(multi.activeIdeas.has("idea-4469"), false);
  assert.equal(multi.activeIdeas.has("idea-4471"), true);
  assert.equal(multi.tokenActive("desk-multi-branch"), false);
  assert.equal(multi.tokenActive("7bb47ae20ded"), false);
});

test("idea-4484 (H1): done TASKS unit never counts as landing-pending even with unreleased Queued line", async () => {
  const nowMs = Date.parse("2026-12-31T15:00:00Z");
  const s = setupIdleKick({
    startAt: nowMs,
    hubLog: [
      { ts: "2026-12-31T14:00:00.000Z", type: "decision", text: "Queued (@bug): idea-4469 (desk-done-branch @ 6aa36df19cdc, PASS)" },
    ],
    tasks: [
      { id: "u-done", status: "done", branch: "desk-done-branch", commit: "6aa36df19cdc", goal: "idea-4469 Opus PASS 0/0/0" },
    ],
    inbox: [
      { id: "idea-4469", title: "Already done", teamId: "vs", laneId: "bug", status: "accepted" },
      { id: "idea-4470", title: "Same branch card", teamId: "vs", laneId: "bug", status: "accepted", branch: "desk-done-branch" },
    ],
  });
  const items = await laneOpenWork({ teamId: "vs", laneId: "bug", rootDir: s.home, baseHome: s.home, hubLaneId: "vs", nowMs });
  assert.deepEqual(items, ["idea-4469 Already done", "idea-4470 Same branch card"]);
});

test("idea-4484 (M1/M3): tokenActive matches whole branch/SHA tokens and >=7 SHA prefixes without substring false matches", () => {
  const nowMs = Date.parse("2026-12-31T15:00:00Z");
  const hubLog = [
    { ts: "2026-12-31T14:00:00.000Z", type: "decision", text: "Queued (@bug): fix-branch-xyz-2 origin/other-branch my-fix-branch-xyz bug-deadbeef12-foo deadbeef1234xyz" },
    { ts: "2026-12-31T14:05:00.000Z", type: "decision", text: "Queued (@bug): (real-branch.) abc1234..def5678 6aa36df19cdc" },
    { ts: "2026-12-31T14:10:00.000Z", type: "done", text: "real-branch-2 landed" },
  ];
  const parsed = queuedTipsFromHubLogText(hubLog.map((e) => JSON.stringify(e)).join("\n"), nowMs);

  // Substring false matches must stay false.
  assert.equal(parsed.tokenActive("fix-branch-xyz"), false);
  assert.equal(parsed.tokenActive("other-branch"), false);
  assert.equal(parsed.tokenActive("deadbeef12"), false);
  assert.equal(parsed.tokenActive("deadbeef1234"), false);
  assert.equal(parsed.tokenActive("006aa36df"), false);
  assert.equal(parsed.tokenActive("6aa36de"), false);

  // Exact tokens, punctuation boundaries, range delimiters, and >=7 SHA prefix matches must be true.
  assert.equal(parsed.tokenActive("real-branch"), true, "release of real-branch-2 must not release real-branch");
  assert.equal(parsed.tokenActive("abc1234"), true);
  assert.equal(parsed.tokenActive("def5678"), true);
  assert.equal(parsed.tokenActive("6aa36df"), true);
  assert.equal(parsed.tokenActive("6aa36df19cdc"), true);
  assert.equal(parsed.tokenActive("6aa36df19cdc0000"), true);
});

test("idea-4484 (M2/M3): unreleased Hub Queued entry expires after 72h TTL and stays active just inside it", async () => {
  const queuedTs = Date.parse("2026-12-28T15:00:00Z");
  const hubLog = [
    { ts: new Date(queuedTs).toISOString(), type: "decision", text: "Queued (@bug): idea-4499 (stale-branch @ deadbeef9999)" },
  ];

  // Just inside 72h: still active.
  const insideNow = queuedTs + IDLE_KICK_QUEUED_TTL_MS - MIN;
  const sInside = setupIdleKick({
    startAt: insideNow,
    hubLog,
    inbox: [{ id: "idea-4499", title: "Still inside TTL", teamId: "vs", laneId: "bug", status: "accepted" }],
  });
  assert.deepEqual(
    await laneOpenWork({ teamId: "vs", laneId: "bug", rootDir: sInside.home, baseHome: sInside.home, hubLaneId: "vs", nowMs: insideNow }),
    [],
  );

  // Past 72h: expired and open again.
  const expiredNow = queuedTs + IDLE_KICK_QUEUED_TTL_MS + 1;
  const parsed = queuedTipsFromHubLogText(hubLog.map((e) => JSON.stringify(e)).join("\n"), expiredNow);
  assert.equal(parsed.activeIdeas.has("idea-4499"), false);
  assert.equal(parsed.tokenActive("stale-branch"), false);
  assert.equal(parsed.tokenActive("deadbeef9999"), false);

  const sExpired = setupIdleKick({
    startAt: expiredNow,
    hubLog,
    inbox: [{ id: "idea-4499", title: "Expired TTL", teamId: "vs", laneId: "bug", status: "accepted" }],
  });
  assert.deepEqual(
    await laneOpenWork({ teamId: "vs", laneId: "bug", rootDir: sExpired.home, baseHome: sExpired.home, hubLaneId: "vs", nowMs: expiredNow }),
    ["idea-4499 Expired TTL"],
  );
});

test("idea-4579 (L2): directory-prefix file overlap blocks nested file without false sibling prefix match", async () => {
  const sBlock = setupIdleKick({
    agents: [
      ag("L", "lead", "bug"),
      ag("OV", "lead", "vs", { status: "running" }),
      ag("W1", "worker", "bug", { status: "running" }),
    ],
    tasks: [
      { id: "unit-a", status: "running", agentId: "W1", files: ["server/"] },
      { id: "unit-b", status: "todo", files: ["server/foo.mjs"] },
    ],
    watches: { sets: [{ owner: "L", items: [{ kind: "agent", ref: "W1", state: "waiting" }] }] },
  });
  await sBlock.tick();
  sBlock.advance(20 * MIN);
  assert.deepEqual(await sBlock.tick(), []);

  const sFree = setupIdleKick({
    agents: [
      ag("L", "lead", "bug"),
      ag("OV", "lead", "vs", { status: "running" }),
      ag("W1", "worker", "bug", { status: "running" }),
    ],
    tasks: [
      { id: "unit-a", status: "running", agentId: "W1", files: ["server/foo"] },
      { id: "unit-b", status: "todo", files: ["server/foobar.mjs"] },
    ],
    watches: { sets: [{ owner: "L", items: [{ kind: "agent", ref: "W1", state: "waiting" }] }] },
  });
  await sFree.tick();
  sFree.advance(11 * MIN);
  const res = await sFree.tick();
  assert.equal(res.length, 1);
  assert.equal(res[0].item, "unit-b");
});

test("idea-4579 (L4): capacity nudge reuses per-unit watch scope to suggest independent unit B", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ilk-l4-"));
  dirs.push(home);
  const teams = [{ id: "vs", name: "VS", paths: [home], lanes: [
    { id: "vs", hub: true },
    { id: "bug", standing: true },
    { id: "art", standing: true },
  ] }];
  const write = (rel, val) => {
    const p = path.join(home, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof val === "string" ? val : JSON.stringify(val));
  };
  write("teams.json", { teams });
  write("docs/lanes/bug/TASKS.json", {
    units: [
      { id: "unit-a", status: "running", agentId: "W-ext", files: ["server/a.mjs"], goal: "Active A" },
      { id: "unit-b", status: "todo", files: ["server/b.mjs"], goal: "Independent B" },
    ],
  });
  write("docs/lanes/art/TASKS.json", {
    units: [{ id: "art-1", status: "todo", goal: "Art slice" }],
  });
  write("watches.json", {
    sets: [{ owner: "LB", items: [{ kind: "agent", ref: "W-ext", state: "waiting" }] }],
  });
  const agents = [
    ag("OV", "lead", "vs"),
    ag("LB", "lead", "bug"),
    ag("LA", "lead", "art"),
    ag("W-ext", "worker", "art", { status: "idle" }),
  ];
  let t = Date.parse("2026-12-31T15:00:00Z");
  const sent = [];
  const kick = createIdleLaneKick({
    rootDir: home,
    baseHome: home,
    env: { VS_QUIET_HOURS: "off" },
    teams: () => teams,
    listAgents: async () => agents,
    send: async (id, text) => { sent.push({ id, text }); },
    log: () => {},
    now: () => t,
    openNeedsYou: () => false,
    cappedFamilies: () => [],
  });
  await kick.tick();
  t += 11 * MIN;
  await kick.tick();
  const cap = sent.find((m) => m.id === "OV" && /fan out/i.test(m.text));
  assert.ok(cap, `expected capacity nudge to OV, got ${JSON.stringify(sent)}`);
  assert.match(cap.text, /bug: unit-b: Independent B/);
  assert.doesNotMatch(cap.text, /unit-a:/);
});
