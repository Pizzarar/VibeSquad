// Owner 12-24: the Overlord sat idle 7.5 h with promised work open. Open TASKS.json units nudge an idle lead again and again.
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { armedWatchOwners, createIdleLaneKick, laneHasOpenNeedsYou, unitsHeldByQuestion } from "../server/idle-lane-kick.mjs";
import { laneArtifactDir } from "../server/lane-spec.mjs";
import { parseSchedulerStatus, workStoppedNotes, workStoppedText } from "../src/shellV2Logic.ts";
import { schedulerStatus } from "../server/studio-scheduler.mjs";
import { clearWorkStopped, workStoppedOf } from "../server/work-stopped.mjs";

const MIN = 60_000;
const START = Date.parse("2026-12-24T04:46:00Z"); // 11:46 PM ET
const ag = (id, role, lane, extra = {}) => ({ id, status: "idle", labels: { role, team: "vs", lane }, ...extra });
const unit = (id, status = "todo", goal = `goal ${id}`) => ({ id, status, goal });
const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

/** A real TASKS.json, inbox, lane log and watches.json in a temp home; only the clock, roster and send are fake. */
function setup({ lane = "vs", units = [unit("pages", "running"), unit("walk")], agents, deps = {} } = {}) {
  clearWorkStopped("vs/vs"); // one server has one store; each test is a fresh server
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "iun-")); dirs.push(home);
  const proj = path.join(home, "proj");
  const tasks = path.join(proj, "docs", "lanes", lane, "TASKS.json");
  fs.mkdirSync(path.dirname(tasks), { recursive: true });
  fs.mkdirSync(path.join(home, "logs"));
  const write = (list) => fs.writeFileSync(tasks, JSON.stringify({ units: list }));
  write(units);
  const cfg = { teams: [{ id: "vs", name: "VS", paths: [proj], lanes: [{ id: "vs", hub: true }, { id: "bug" }] }] };
  fs.writeFileSync(path.join(home, "teams.json"), JSON.stringify(cfg));
  let t = START;
  const s = { home, proj, cfg, tasks, write, sent: [], logs: [], results: [], agents: agents ?? [ag("OV", "lead", "vs")], now: () => t };
  const readUnits = () => JSON.parse(fs.readFileSync(tasks, "utf8")).units
    .filter((u) => ["todo", "running"].includes(u.status)).map((u) => ({ text: `${u.id}: ${u.goal}`, unit: u }));
  s.start = (at = t) => { t = at; s.kick = createIdleLaneKick({
    rootDir: home, baseHome: home, env: {}, teams: () => cfg.teams, asleepTeams: () => new Set(),
    listAgents: async () => s.agents, now: () => t, openWork: async () => readUnits(), cappedFamilies: () => [],
    send: async (id, text) => { s.sent.push({ id, text, at: (t - START) / MIN }); },
    log: (e) => s.logs.push(e.text), stateFile: path.join(home, "runner", "idle-nudges.json"), ...deps,
  }); };
  s.start();
  s.setClock = (at) => { t = at; };
  s.run = async (mins) => { for (let i = 0; i < mins; i++) { s.results.push(...await s.kick.tick()); t += MIN; } };
  s.logEntry = (e) => fs.appendFileSync(path.join(home, "logs", `vs--${lane}.jsonl`), JSON.stringify({ ts: new Date(t).toISOString(), ...e }) + "\n");
  s.ats = () => s.sent.map((x) => x.at);
  return s;
}

test("replay of last night: idle from 11:46 PM with open units nudges at 10, 20, 40, then every 60 min, with an owner question open", async () => {
  const s = setup();
  s.logEntry({ type: "needs-you", text: "Does the new page look right?" });
  await s.run(451); // to 7:17 AM
  assert.deepEqual(s.ats(), [10, 30, 70, 130, 190, 250, 310, 370, 430]);
  assert.ok(s.sent.every((x) => x.id === "OV"));
  assert.match(s.sent[0].text, /pages: goal pages; walk: goal walk/);
  assert.match(s.sent[0].text, /Act on your lean/);
  assert.match(s.sent[0].text, /do not stop to ask/);
});

test("two ignored nudges put one note on the project's status; it goes when the units are done, and nothing fires after", async () => {
  const s = setup();
  await s.run(40);
  assert.equal(workStoppedOf("vs"), null);
  await s.run(2);
  assert.deepEqual(workStoppedOf("vs"), { project: "vs", lane: "vs", since: new Date(START).toISOString(), left: ["goal pages", "goal walk"] });
  const opts = { homeDir: s.home, rootDir: s.home, teamsConfig: s.cfg, readProposalsFn: () => ({ proposals: [] }) };
  assert.equal(schedulerStatus({ ...opts, project: "VS" }).workStopped.since, new Date(START).toISOString());
  assert.equal("workStopped" in schedulerStatus(opts), false);
  s.write([unit("pages", "done"), unit("walk", "blocked")]);
  await s.run(600);
  assert.equal(s.sent.length, 2);
  assert.equal(workStoppedOf("vs"), null);
  assert.equal(s.results.filter((r) => r.action === "work-stopped").length, 1);
});

test("Home words the note in one plain line", () => {
  const body = { work: [], projects: {}, workStopped: { since: new Date(START).toISOString(), left: ["Usage page", "Final walk", 7] } };
  const note = parseSchedulerStatus(body).workStopped;
  assert.match(workStoppedText(note, START + 60 * MIN), /^Work stopped at \d{1,2}:46\s[AP]M: Usage page \(\+1 more\)$/);
  assert.match(workStoppedText(note, START + 48 * 60 * MIN), /^Work stopped at \w{3},? /);
  assert.equal(workStoppedText(undefined, START), null);
  assert.equal("workStopped" in parseSchedulerStatus({ work: [], workStopped: { left: "x" } }), false);
});

test("Home names the project in each note when more than one shows", () => {
  const at = (left) => ({ since: new Date(START).toISOString(), left });
  const a = { id: "a", name: "Alpha", note: at(["Usage page"]) }, b = { id: "b", name: "Beta", note: at(["Walk", "Art"]) }, idle = { id: "c", name: "Gamma" };
  const texts = (...list) => workStoppedNotes(list, START).map((n) => n.text);
  assert.match(texts(a, idle)[0], /^Work stopped at [^:]+:46\s[AP]M: Usage page$/);
  const two = texts(a, idle, b);
  assert.equal(two.length, 2);
  assert.match(two[0], /^Work stopped in Alpha at [^:]+:46\s[AP]M: Usage page$/);
  assert.match(two[1], /^Work stopped in Beta at [^:]+:46\s[AP]M: Walk \(\+1 more\)$/);
  assert.deepEqual(texts(idle), []);
});

test("units finished since the cached read are not nudged", async () => {
  const s = setup();
  await s.run(9);
  s.write([unit("pages", "done")]);
  await s.run(60);
  assert.deepEqual(s.sent, []);
});

test("a short reply to a nudge keeps the gaps growing; a long turn, a later turn or a worker resets them", async () => {
  const s = setup();
  const turn = async (mins) => { s.agents[0].status = "running"; await s.run(mins); s.agents[0].status = "idle"; };
  await s.run(11);
  await turn(1); // "ok" and idle again
  await s.run(60);
  assert.deepEqual(s.ats(), [10, 30, 70]);
  await turn(7); // real work from 72 to 79
  await s.run(12);
  assert.deepEqual(s.ats(), [10, 30, 70, 89]);
  await s.run(5);
  await turn(1); // not a reply to the last nudge: the owner or a report woke it
  const from = s.now();
  await s.run(11);
  assert.equal(s.sent.length, 5);
  assert.equal(START + s.sent[4].at * MIN, from + 10 * MIN);
  s.agents.push(ag("W", "worker", "vs", { status: "running" }));
  await s.run(120);
  assert.equal(s.sent.length, 5);
  s.agents[1].status = "idle"; // its report is on the way: a full idle stretch first
  await s.run(9);
  assert.equal(s.sent.length, 5);
  await s.run(3);
  assert.equal(s.sent.length, 6);
});

test("an owner turn minutes after a quick reply counts as new work", async () => {
  const s = setup();
  const turn = async () => { s.agents[0].status = "running"; await s.run(1); s.agents[0].status = "idle"; };
  await s.run(11);
  await turn(); // reply to the nudge at 10
  await s.run(3);
  await turn(); // minute 15: someone else woke it
  await s.run(12);
  assert.deepEqual(s.ats(), [10, 26]);
});

test("a changed unit list starts the gaps again", async () => {
  const s = setup();
  await s.run(75); // 10, 30, 70
  s.write([unit("pages", "done"), unit("walk")]);
  await s.run(20);
  assert.equal(s.sent.length, 4);
  assert.match(s.sent[3].text, /open recorded work: walk: goal walk\. /);
});

const inboxOnly = [{ id: "idea-1", title: "Old card", teamId: "vs", laneId: "vs", status: "parked" }];
test("a hub inbox card alone sends no nudge, and the default unit reader uses the file `vs task list` reads", async () => {
  const s = setup({ units: [], deps: { openWork: undefined } });
  assert.equal(path.join(laneArtifactDir("vs", "vs", s.home, s.proj), "TASKS.json"), s.tasks);
  fs.writeFileSync(path.join(s.home, "inbox.json"), JSON.stringify(inboxOnly));
  await s.run(60);
  assert.deepEqual(s.sent, []);
});

test("a hub Buddy is not nudged in the Overlord's place", async () => {
  const s = setup({ agents: [ag("B", "brainstorm", "vs")] });
  await s.run(60);
  assert.deepEqual(s.sent, []);
});

for (const [name, over, extra] of [
  ["busy worker", { agents: [ag("OV", "lead", "vs"), ag("W", "worker", "vs", { status: "running" })] }],
  ["armed watch", { deps: { armedOwners: async () => new Set(["OV"]) } }],
  ["pending permission", { agents: [ag("OV", "lead", "vs", { pendingPermissions: [{ id: "p" }] })] }],
  ["asleep project", { deps: { asleepTeams: () => new Set(["vs"]) } }],
  ["capped provider", { agents: [ag("OV", "lead", "vs", { provider: "claude" })], deps: { cappedFamilies: () => ["claude"] } }],
  ["mid-turn on a fresh read", { deps: { freshAgent: async () => ({ status: "running" }) } }],
  ["archived on a fresh read", { deps: { freshAgent: async () => ag("OV", "lead", "vs", { archivedAt: "2026-12-24T04:50:00Z" }) } }],
  ["retired on a fresh read", { deps: { freshAgent: async () => ag("OV", "former-lead", "vs") } }],
  ["waiting on the owner on a fresh read", { deps: { freshAgent: async () => ag("OV", "lead", "vs", { requiresAttention: true }) } }],
  ["capped kin: deepseek on a capped opencode", { agents: [ag("OV", "lead", "vs", { provider: "deepseek" })], deps: { cappedFamilies: () => ["opencode"] } }],
  ["capped kin: grok on a capped grok-sub", { agents: [ag("OV", "lead", "vs", { provider: "grok" })], deps: { cappedFamilies: () => ["grok-sub"] } }],
  ["quiet hours", {}, (s) => fs.writeFileSync(path.join(s.home, "settings.json"),
    JSON.stringify({ runner: { quietHours: { enabled: true, start: "00:00", end: "23:59", exemptSquads: [], until: null } } }))],
  ["project hold", {}, (s) => {
    fs.mkdirSync(path.join(s.home, "studio-scheduler"));
    fs.writeFileSync(path.join(s.home, "studio-scheduler", "state.json"),
      JSON.stringify({ projects: { vs: { held: true } }, work: {}, events: [], opLog: {}, opOrder: [], pending: {} }));
  }],
  ["question naming every unit", { units: [unit("pages")] }, (s) => s.logEntry({ type: "needs-you", text: "OK to ship pages?" })],
]) {
  test(`guard: ${name} -> no nudge`, async () => {
    const s = setup(over);
    extra?.(s);
    await s.run(130);
    assert.deepEqual(s.sent, []);
    assert.equal(workStoppedOf("vs"), null);
  });
}

test("a question holds only the unit it names, until it is answered", async () => {
  const s = setup();
  s.logEntry({ type: "needs-you", text: "Which look for the pages?", refs: ["pages"] });
  await s.run(11);
  assert.match(s.sent[0].text, /work: walk: goal walk\./);
  const units = [unit("pages"), unit("page")];
  const line = (type, text) => JSON.stringify({ ts: new Date(START).toISOString(), type, text });
  const held = (...l) => [...unitsHeldByQuestion(l.join("\n"), units, START)];
  assert.deepEqual(held(line("needs-you", "pages?")), ["pages"]);
  assert.deepEqual(held(line("needs-you", "pages?"), line("decision", "page: go")), ["pages"]);
  assert.deepEqual(held(line("needs-you", "pages?"), line("you", "yes")), []);
  assert.equal(await laneHasOpenNeedsYou({ teamId: "vs", laneId: "vs", baseHome: s.home, nowMs: s.now() }), true);
});

test("other lanes: units repeat too, with one escalation to the Overlord; a failed send is not counted as ignored", async () => {
  const s = setup({ lane: "bug", agents: [ag("L", "lead", "bug"), ag("OV", "lead", "vs", { status: "running" })] });
  await s.run(135);
  assert.deepEqual(s.sent.map((x) => [x.id, x.at]), [["L", 10], ["L", 30], ["OV", 40], ["L", 70], ["L", 130]]);
  const f = setup({ deps: { send: async () => ({ delivered: false }) } });
  await f.run(60);
  assert.equal(workStoppedOf("vs"), null);
  assert.deepEqual(f.results, []);
});

test("a watch counts as armed only while something in it can still finish", async () => {
  const s = setup();
  const set = (items, extra) => fs.writeFileSync(path.join(s.home, "watches.json"), JSON.stringify({ sets: [{ id: "w", owner: "OV", items, ...extra }] }));
  const agent = (ref, state) => ({ kind: "agent", ref, state });
  const armed = async (...agents) => (await armedWatchOwners(s.home, agents)).has("OV");
  set([agent("W", "waiting")]);
  assert.equal(await armed(ag("W", "worker", "vs", { status: "running" })), true);
  assert.equal(await armed(), false, "archived worker");
  set([agent("W", "stalled"), agent("X", "done")]);
  assert.equal(await armed(ag("W", "worker", "vs"), ag("X", "worker", "vs")), false, "finished without a report");
  assert.equal(await armed(ag("W", "worker", "vs", { status: "running" })), true, "silent but turning");
  set([{ kind: "suite", ref: "any", state: "waiting" }]);
  assert.equal(await armed(), true);
  set([{ kind: "suite", ref: "any", state: "stalled" }]);
  assert.equal(await armed(), false);
  set([]);
  assert.equal(await armed(), false, "nothing left to wait for");
  set([agent("W", "stalled")]);
  await s.run(11);
  assert.equal(s.sent.length, 1);
});

test("a hub Buddy's turns do not restart the Overlord's gaps or clear Work stopped", async () => {
  const s = setup({ agents: [ag("OV", "lead", "vs"), ag("B", "brainstorm", "vs")] });
  const buddyTurn = async (mins) => { s.agents[1].status = "running"; await s.run(mins); s.agents[1].status = "idle"; };
  await s.run(15);
  await buddyTurn(1);
  await s.run(26); // to 42
  assert.deepEqual(s.ats(), [10, 30]);
  assert.ok(workStoppedOf("vs"));
  await buddyTurn(7); // a long one too
  assert.ok(workStoppedOf("vs"));
  await s.run(100);
  assert.deepEqual(s.ats(), [10, 30, 70, 130]);
});

test("a Buddy's turn right after the lead's reply does not make the lead's next turn look long", async () => {
  const s = setup({ agents: [ag("OV", "lead", "vs"), ag("B", "brainstorm", "vs")] });
  const turn = async (i, mins) => { s.agents[i].status = "running"; await s.run(mins); s.agents[i].status = "idle"; };
  await s.run(11);
  await turn(0, 1); // the reply, 11 to 12
  await turn(1, 20); // the Buddy, 12 to 32
  await s.run(1); // nudge 2 at 32
  await turn(0, 1); // the reply to it
  await s.run(50);
  assert.deepEqual(s.ats(), [10, 32, 72]);
});

test("a lane with units and no lead: its Buddy is never nudged, the Overlord is told once per unit list", async () => {
  const s = setup({ lane: "bug", agents: [ag("B", "brainstorm", "bug"), ag("OV", "lead", "vs", { status: "running" })] });
  await s.run(400);
  assert.deepEqual(s.sent.map((x) => [x.id, x.at]), [["OV", 10]]);
  assert.match(s.sent[0].text, /Lane bug has open recorded work but no live lead: pages: goal pages; walk: goal walk\./);
  s.write([unit("pages", "todo"), unit("walk", "running")]); // same units, other states
  s.agents[0].status = "running"; await s.run(2); s.agents[0].status = "idle";
  await s.run(60);
  assert.equal(s.sent.length, 1);
  s.write([unit("walk"), unit("new")]);
  await s.run(60);
  assert.deepEqual(s.sent.map((x) => x.id), ["OV", "OV"]);
  s.write([]);
  await s.run(60);
  assert.equal(s.sent.length, 2);
});

test("a lane with no lead waits for an Overlord to tell, and its Buddy still gets the lane's cards once", async () => {
  const card = { text: "idea-7 a card" };
  const s = setup({ lane: "bug", agents: [ag("B", "brainstorm", "bug")],
    deps: { openWork: async () => [{ text: "pages: goal pages", unit: unit("pages") }, card] } });
  await s.run(30);
  assert.deepEqual(s.sent.map((x) => [x.id, x.at]), [["B", 10]]);
  assert.match(s.sent[0].text, /idea-7 a card/);
  s.agents.push(ag("OV", "lead", "vs", { status: "running" }));
  await s.run(60);
  assert.deepEqual(s.sent.map((x) => x.id), ["B", "OV"]);
});

test("a short gap between two leads is not reported as a lane with no lead", async () => {
  const s = setup({ lane: "bug", agents: [ag("L", "lead", "bug", { status: "running" }), ag("B", "brainstorm", "bug"), ag("OV", "lead", "vs", { status: "running" })] });
  await s.run(20);
  const [lead] = s.agents.splice(0, 1);
  await s.run(5);
  s.agents.unshift(lead);
  await s.run(20);
  assert.deepEqual(s.sent, []);
});

/** A server restart: a new process has no notes and no nudge state in memory. */
const restart = (s, downMin = 0) => { clearWorkStopped("vs/vs"); s.start(s.now() + downMin * MIN); };

test("a server restart keeps the count, the gaps and the Work stopped line", async () => {
  const s = setup();
  await s.run(45); // 10, 30, note at 40
  restart(s, 1);
  const note = workStoppedOf("vs");
  assert.equal(note?.since, new Date(START).toISOString());
  await s.run(100);
  assert.deepEqual(s.ats(), [10, 30, 70, 130]);
  assert.equal(s.results.filter((r) => r.action === "work-stopped").length, 1);
});

test("a roster still filling after a restart does not lose the saved run", async () => {
  const s = setup();
  await s.run(35);
  const agents = s.agents;
  restart(s);
  s.agents = [];
  await s.run(2);
  s.agents = agents;
  s.agents[0].lastProgressAt = new Date(START).toISOString();
  await s.run(60);
  assert.deepEqual(s.ats(), [10, 30, 70]);
});

test("with nothing saved, an Overlord idle since long before the start waits one full interval", async () => {
  for (const text of [null, "{broken", JSON.stringify({ runs: { "vs/vs": { count: "x" } } })]) {
    const s = setup({ agents: [ag("OV", "lead", "vs", { lastProgressAt: new Date(START - 600 * MIN).toISOString() })] });
    if (text) {
      fs.mkdirSync(path.join(s.home, "runner"), { recursive: true });
      fs.writeFileSync(path.join(s.home, "runner", "idle-nudges.json"), text);
      s.start();
    }
    await s.run(31);
    assert.deepEqual(s.ats(), [10, 30]);
  }
});

test("a restart does not repeat the no-lead report", async () => {
  const s = setup({ lane: "bug", agents: [ag("B", "brainstorm", "bug"), ag("OV", "lead", "vs", { status: "running" })] });
  await s.run(15);
  restart(s);
  await s.run(60);
  assert.deepEqual(s.ats(), [10]);
});

test("Work stopped goes when the Overlord does, with or without others left in the lane", async () => {
  for (const left of [[], [ag("B", "brainstorm", "vs")], [ag("W", "worker", "vs")]]) {
    const s = setup();
    await s.run(42);
    assert.ok(workStoppedOf("vs"));
    s.agents = left;
    await s.run(1);
    assert.equal(workStoppedOf("vs"), null);
  }
});

test("the clock stepping back neither stops the nudges nor turns real work into a reply", async () => {
  const s = setup();
  await s.run(31); // 10, 30
  s.setClock(s.now() - 300 * MIN);
  await s.run(102); // 70 and 130 on the old clock
  assert.equal(s.sent.length, 4);
  const w = setup();
  await w.run(20); // nudge at 10
  w.setClock(w.now() - 300 * MIN);
  w.agents[0].status = "running"; await w.run(1); w.agents[0].status = "idle"; // 10 min after the nudge: not a reply
  const from = w.now();
  await w.run(11);
  assert.deepEqual(w.ats(), [10, (from - START) / MIN + 10]);
});

const bugLane = (over = {}) => setup({ lane: "bug", agents: [ag("L", "lead", "bug"), ag("OV", "lead", "vs", { status: "running" })], ...over });

test("units added after a card kick use normal gaps and completing them re-arms the pending card", async () => {
  const card = { text: "idea-7 a card" };
  let work = [card];
  const s = bugLane({ deps: { openWork: async () => work } });
  await s.run(12);
  assert.deepEqual(s.ats(), [10]);
  assert.match(s.sent[0].text, /idea-7/);
  work = [{ text: "pages: goal pages", unit: unit("pages") }, card];
  await s.run(60); // the units are read at 16, but the lead was just kicked at 10
  assert.deepEqual(s.sent.map((x) => [x.id, x.at]), [["L", 10], ["L", 20], ["L", 40], ["OV", 50]]);
  assert.match(s.sent[1].text, /open recorded work: pages/);
  work = [card];
  await s.run(60);
  assert.deepEqual(s.sent.filter((x) => /idea-7/.test(x.text)).map(({ at }) => at), [10, 84]);
});

const noLead = () => setup({ lane: "bug", agents: [ag("B", "brainstorm", "bug"), ag("OV", "lead", "vs", { status: "running" })] });
const savedTold = (s) => JSON.parse(fs.readFileSync(path.join(s.home, "runner", "idle-nudges.json"), "utf8")).noLeadTold;

test("a lane that got a lead and lost it again is reported again, after a full interval", async () => {
  const s = noLead();
  await s.run(20);
  assert.deepEqual(s.ats(), [10]);
  s.agents.push(ag("L", "lead", "bug", { status: "running" }));
  await s.run(20); // to 40
  assert.deepEqual(savedTold(s), {});
  const lead = s.agents.pop();
  await s.run(5); // a short gap: nothing
  s.agents.push(lead);
  await s.run(5);
  assert.deepEqual(s.ats(), [10]);
  s.agents.pop(); // gone for good at 50
  await s.run(100);
  assert.deepEqual(s.ats(), [10, 60]);
});

test("the no-lead report is forgotten when the units finish, also with nobody left in the lane", async () => {
  for (const empty of [false, true]) {
    const s = noLead();
    await s.run(15);
    assert.deepEqual(Object.keys(savedTold(s)), ["vs/bug"]);
    if (empty) s.agents.shift();
    await s.run(20);
    assert.deepEqual(Object.keys(savedTold(s)), ["vs/bug"], "still open: kept, so it is not repeated");
    s.write([unit("pages", "done"), unit("walk", "done")]);
    await s.run(10);
    assert.deepEqual(savedTold(s), {});
    assert.deepEqual(s.ats(), [10]);
  }
});

test("a removed lane leaves the saved state; an unreadable registry drops nothing", async () => {
  const s = noLead();
  await s.run(15);
  s.agents.shift();
  const all = s.cfg.teams;
  s.cfg.teams = [];
  await s.run(1);
  assert.deepEqual(Object.keys(savedTold(s)), ["vs/bug"]);
  s.cfg.teams = [{ ...all[0], lanes: [all[0].lanes[0], { id: "bug", state: "removed" }] }];
  await s.run(1);
  assert.deepEqual(savedTold(s), {});
});

test("units closed since the cached read: no Work stopped note and no escalation", async () => {
  for (const lane of ["vs", "bug"]) {
    const s = lane === "bug" ? bugLane() : setup();
    await s.run(38); // nudges at 10 and 30, last cached read at 36
    s.write([unit("pages", "done"), unit("walk", "done")]);
    for (let i = 0; i < 10; i++) { await s.run(1); assert.equal(workStoppedOf("vs"), null); }
    assert.deepEqual(s.ats(), [10, 30]);
    assert.deepEqual(s.results.filter((r) => r.action !== "kick"), []);
  }
});

test("units held by an owner question are not called stopped, and the gaps stay as they were", async () => {
  const s = setup();
  await s.run(35);
  s.logEntry({ type: "needs-you", text: "OK to ship pages and walk?" });
  await s.run(10); // to 45
  assert.equal(workStoppedOf("vs"), null);
  s.logEntry({ type: "you", text: "yes" });
  await s.run(30);
  assert.deepEqual(s.ats(), [10, 30, 70]);
  assert.ok(workStoppedOf("vs"));
});
