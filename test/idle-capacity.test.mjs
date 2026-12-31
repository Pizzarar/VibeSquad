import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createIdleLaneKick, IDLE_KICK_MIN } from "../server/idle-lane-kick.mjs";
import { ROLE_PROVIDER_CHAINS } from "../server/provider-failover.mjs";

const MIN = 60_000;
const agent = (id, role, lane) => ({ id, status: "idle", provider: "codex", labels: { role, team: "vs", lane } });
const card = (id, lane, title) => ({ id, title, teamId: "vs", laneId: lane, status: "accepted" });

function setup({ twoLanes = false, overrides = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), "idle-capacity-"));
  const teams = [{ id: "vs", paths: [home], lanes: [
    { id: "vibesquad", hub: true },
    { id: "bug", standing: true },
    ...(twoLanes ? [{ id: "art", standing: true }] : []),
  ] }];
  const write = (file, value, raw = false) => {
    const path = join(home, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, raw ? value : JSON.stringify(value));
  };
  write("teams.json", { teams });
  const agents = [agent("OV", "lead", "vibesquad"), agent("L", "lead", "bug")];
  if (twoLanes) agents.push(agent("A", "lead", "art"));
  let now = Date.parse("2026-12-30T06:00:00Z");
  const sent = [];
  const start = () => createIdleLaneKick({
    rootDir: home, baseHome: home, teams: () => teams, env: { VS_QUIET_HOURS: "off" },
    listAgents: async () => agents, now: () => now, asleepTeams: () => new Set(),
    stateFile: join(home, "runner", "idle-nudges.json"), workTtlMs: 0,
    send: async (id, text) => { sent.push({ id, text }); }, log: () => {}, ...overrides,
  });
  let kick = start();
  return {
    agents, teams, write, sent, cards: (cards) => write("inbox.json", cards),
    log: (lane, type, text) => {
      const path = join(home, "logs", `vs--${lane}.jsonl`);
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, JSON.stringify({ type, text, ts: new Date(now).toISOString() }) + "\n");
    },
    tasks: (units, lane = "bug") => write(`docs/lanes/${lane}/TASKS.json`, { units }),
    tick: (advance = 0) => { now += advance * MIN; return kick.tick(); },
    restart: () => { kick = start(); },
  };
}

for (const completion of ["worker", "done", "blocked", "archived", "parked"]) {
  test(`a ${completion} completion re-arms the kick with a card left open`, async () => {
    const s = setup();
    const first = card("idea-1", "bug", "First card");
    const next = card("idea-2", "bug", "Next card");
    const task = ["done", "blocked"].includes(completion);
    s.cards(task || completion === "worker" ? [next] : [first, next]);
    await s.tick();
    await s.tick(IDLE_KICK_MIN);
    assert.match(s.sent.at(-1).text, task || completion === "worker" ? /idea-2/ : /idea-1/);

    if (task) {
      s.tasks([{ id: "slice", status: "running" }]);
      await s.tick(1);
      s.tasks([{ id: "slice", status: completion }]);
    } else if (completion === "worker") {
      const worker = { ...agent("W", "worker", "bug"), status: "running" };
      s.agents.push(worker);
      await s.tick(1);
      worker.status = "idle";
    } else {
      s.cards([{ ...first, status: completion, parkedAt: "2026-12-30T06:11:00Z" }, next]);
    }
    await s.tick(1);
    await s.tick(IDLE_KICK_MIN - 1);
    assert.equal(s.sent.length, 1);
    await s.tick(1);
    assert.deepEqual(s.sent.map(({ id }) => id), ["L", "L"]);
    assert.match(s.sent.at(-1).text, /idea-2 Next card/);
  });
}

test("a completion with nothing open sends no follow-up and leaves the lane ready for new work", async () => {
  const s = setup();
  const first = card("idea-1", "bug", "First card");
  s.cards([first]);
  await s.tick();
  await s.tick(IDLE_KICK_MIN);
  const worker = { ...agent("W", "worker", "bug"), status: "running" };
  s.agents.push(worker);
  await s.tick(1);
  worker.status = "idle";
  s.cards([{ ...first, status: "archived" }]);
  await s.tick(1);
  await s.tick(1);
  assert.equal(s.sent.length, 1);
  s.cards([card("idea-2", "bug", "New card")]);
  await s.tick(1);
  assert.match(s.sent.at(-1).text, /idea-2 New card/);
});

function capacitySetup(overrides) {
  const s = setup({ twoLanes: true, overrides });
  s.cards([card("idea-11", "art", "Draw map"), card("idea-12", "bug", "Fix picker")]);
  return s;
}

const capacityMessages = (s) => s.sent.filter(({ id, text }) => id === "OV" && /fan out/i.test(text));

test("a question scoped to a blocked unit leaves cards eligible for a capacity nudge", async () => {
  const s = capacitySetup();
  s.tasks([{ id: "art-slice", status: "blocked" }], "art");
  s.log("art", "needs-you", "Approve art-slice?");
  await s.tick();
  await s.tick(IDLE_KICK_MIN);
  assert.equal(capacityMessages(s).length, 1);
  assert.match(capacityMessages(s)[0].text, /art: idea-11 Draw map/);
});

test("two standing idle lanes prompt their Overlord with each lane and top item", async () => {
  const s = capacitySetup();
  await s.tick();
  assert.deepEqual(capacityMessages(s), []);
  await s.tick(IDLE_KICK_MIN - 1);
  assert.deepEqual(capacityMessages(s), []);
  await s.tick(1);
  assert.equal(capacityMessages(s).length, 1);
  assert.match(capacityMessages(s)[0].text, /art[^\n]*idea-11 Draw map/);
  assert.match(capacityMessages(s)[0].text, /bug[^\n]*idea-12 Fix picker/);
});

test("a feature lead finishing a turn starts that lane's idle interval again", async () => {
  const s = capacitySetup();
  await s.tick();
  s.agents[2].status = "running";
  await s.tick(IDLE_KICK_MIN);
  s.agents[2].status = "idle";
  await s.tick(1);
  await s.tick(IDLE_KICK_MIN - 1);
  assert.deepEqual(capacityMessages(s), []);
  await s.tick(1);
  assert.equal(capacityMessages(s).length, 1);
});

test("a paused project with two empty lanes and an unassigned card sends no capacity nudge", async () => {
  const s = capacitySetup();
  s.cards([card("idea-20", "_unassigned", "Squad queue")]);
  s.write("studio-scheduler/state.json", {
    projects: { vs: { held: true } }, work: {}, slots: [],
    events: [], opLog: {}, opOrder: [], pending: {}, waves: {},
  });
  await s.tick();
  await s.tick(IDLE_KICK_MIN);
  assert.deepEqual(capacityMessages(s), []);
});

test("an unassigned card must pass the hub's direction gate", async () => {
  const s = capacitySetup();
  s.cards([card("idea-20", "_unassigned", "Squad queue")]);
  s.teams[0].direction = { autonomy: "health" };
  s.write("teams.json", { teams: s.teams });
  await s.tick();
  await s.tick(IDLE_KICK_MIN);
  assert.deepEqual(capacityMessages(s), []);
});

for (const hasFallback of [true, false]) {
  test(`a gated Squad card is skipped ${hasFallback ? "in favor of the next eligible card" : "without sending a nudge"}`, async () => {
    const s = capacitySetup();
    const gated = { ...card("idea-20", "_unassigned", "Gated Squad card"), promiseRef: "invalid" };
    const fallback = card("idea-21", "_unassigned", "Eligible Squad card");
    s.cards(hasFallback ? [gated, fallback] : [gated]);

    await s.tick();
    await s.tick(IDLE_KICK_MIN);

    const messages = capacityMessages(s);
    if (hasFallback) {
      assert.equal(messages.length, 1);
      assert.match(messages[0].text, /Squad inbox: idea-21 Eligible Squad card/);
      assert.doesNotMatch(messages[0].text, /idea-20/);
    } else {
      assert.deepEqual(messages, []);
    }
  });
}

test("the Squad throttle holds even for changed items and survives a restart", async () => {
  const s = capacitySetup();
  await s.tick();
  await s.tick(IDLE_KICK_MIN);
  assert.equal(capacityMessages(s).length, 1);
  s.cards([card("idea-11", "art", "Draw map"), card("idea-13", "bug", "Fix queue")]);
  s.restart();
  await s.tick();
  await s.tick(29);
  assert.equal(capacityMessages(s).length, 1);
  await s.tick(1);
  assert.equal(capacityMessages(s).length, 2);
  assert.match(capacityMessages(s)[1].text, /idea-13 Fix queue/);
  await s.tick(30);
  assert.equal(capacityMessages(s).length, 3);
});

test("the throttle interval can be overridden for a tick test", async () => {
  const s = capacitySetup({ capacityNudgeMs: 2 * MIN });
  await s.tick();
  await s.tick(IDLE_KICK_MIN);
  await s.tick(1);
  assert.equal(capacityMessages(s).length, 1);
  await s.tick(1);
  assert.equal(capacityMessages(s).length, 2);
});

test("another Squad has its own throttle and receives only its own backlog", async () => {
  const s = capacitySetup();
  await s.tick();
  await s.tick(IDLE_KICK_MIN);
  s.teams.push({ ...s.teams[0], id: "other" });
  for (const a of s.agents.slice()) {
    s.agents.push({ ...a, id: `other-${a.id}`, labels: { ...a.labels, team: "other" } });
  }
  s.cards([
    card("idea-12", "bug", "Fix picker"),
    { ...card("idea-22", "_unassigned", "Other queue"), teamId: "other" },
  ]);
  await s.tick(1);
  assert.equal(s.sent.some(({ id }) => id === "other-OV"), false);
  await s.tick(IDLE_KICK_MIN);
  assert.equal(capacityMessages(s).length, 1);
  const other = s.sent.find(({ id }) => id === "other-OV");
  assert.match(other.text, /idea-22 Other queue/);
  assert.doesNotMatch(other.text, /idea-12/);
});

test("two empty lanes can pick up an unassigned Squad card, including a lane with no live lead", async () => {
  const s = capacitySetup();
  s.agents.pop();
  s.cards([card("idea-20", "_unassigned", "Squad queue")]);
  await s.tick();
  await s.tick(IDLE_KICK_MIN);
  assert.equal(capacityMessages(s).length, 1);
  assert.match(capacityMessages(s)[0].text, /bug: Available.*\n- art: Available.*\nSquad inbox: idea-20 Squad queue/);
});

test("three idle lanes with recorded tasks name the first task in each lane", async () => {
  const s = capacitySetup();
  s.teams[0].lanes.push({ id: "ui", standing: true });
  s.cards([]);
  for (const lane of ["bug", "art", "ui"]) s.tasks([{ id: `${lane}-next`, status: "todo" }], lane);
  await s.tick();
  await s.tick(IDLE_KICK_MIN);
  assert.equal(capacityMessages(s).length, 1);
  assert.match(capacityMessages(s)[0].text, /bug: bug-next\n- art: art-next\n- ui: ui-next/);
});

test("an explicit open spec block counts as work for idle capacity", async () => {
  const s = capacitySetup();
  s.cards([]);
  s.write("docs/lanes/art/SPEC.md", "# Art\n\n- A1 DONE\n- A2 TODO Draw map\n", true);
  await s.tick();
  await s.tick(IDLE_KICK_MIN);
  assert.equal(capacityMessages(s).length, 1);
  assert.match(capacityMessages(s)[0].text, /art: spec block A2/);
});

test("idea-4525: SPEC narrative rule bullets (S10, R12) do not count, while state fields and ## Units entries (U2/U3) do", async () => {
  const s = capacitySetup();
  s.cards([card("idea-12", "bug", "Fix picker")]);
  s.write("docs/lanes/art/SPEC.md", [
    "# Economy Balance",
    "",
    "## Rules",
    "- S10 runs on the forge (Linux) ONLY via `tools/run_godot.sh s10 --seed N ...` (queues through the vs slot pool; ... never cancel/retry a queued run; ...)",
    "- R12: worker prompts open with `cd <abs worktree> || exit; pwd`; no reset/checkout/stash/clean in the shared main checkout.",
  ].join("\n"), true);
  await s.tick();
  await s.tick(IDLE_KICK_MIN);
  assert.equal(capacityMessages(s).length, 1);
  assert.match(capacityMessages(s)[0].text, /art: Available for a Squad item/);
  assert.doesNotMatch(capacityMessages(s)[0].text, /spec block (S10|R12)/);

  s.write("docs/lanes/art/SPEC.md", [
    "# Wireframe",
    "",
    "## Units",
    "- U1 (this): layout spec format + first spec. Plain JSON, one file per screen under `docs/lanes/drawing-board/specs/`, validated by `src/wireframeSpec.ts`.",
    "- U2: canvas UI (reuse `Bbox`/`Point` from `src/darkroomAnnotate.ts`). Not started.",
    "- U3: mockup-vs-built diff + @blueprint link (`src/BlueprintView.tsx`). Not started.",
  ].join("\n"), true);
  await s.tick(30);
  assert.equal(capacityMessages(s).length, 2);
  assert.match(capacityMessages(s)[1].text, /art: spec block U2/);
});

test("idea-4525: a spec block matched by blocked TASKS units is suppressed", async () => {
  const s = capacitySetup();
  s.cards([card("idea-12", "bug", "Fix picker")]);
  s.write("docs/lanes/art/SPEC.md", "# Economy Balance\n\n- S10: todo run suite\n", true);
  s.tasks([
    { id: "ECO-T5-S10-SPEC", status: "blocked" },
    { id: "ECO-T5-S10-RUNS", status: "blocked" },
  ], "art");
  await s.tick();
  await s.tick(IDLE_KICK_MIN);
  assert.deepEqual(capacityMessages(s), []);
});

for (const [reason, hold] of [
  ["triage-parked card", (s) => s.cards([
    card("idea-12", "bug", "Fix picker"),
    { ...card("idea-11", "art", "Draw map"), status: "parked", parkedAt: "2026-12-30T06:00:00Z" },
  ])],
  ["card named by an open needs-you", (s) => {
    s.cards([card("idea-12", "bug", "Fix picker"), card("idea-11", "art", "Draw map")]);
    s.log("art", "needs-you", "Approve idea-11?");
  }],
  ["blocked TASKS unit", (s) => s.tasks([{ id: "art-slice", status: "blocked" }], "art")],
  ["blocked spec row whose description says pending", (s) => {
    s.write("docs/lanes/art/SPEC.md", "# Art\n\n- S10 BLOCKED until the owner opens a new queue (pending external approval)\n", true);
  }],
]) {
  test(`capacity omits a lane with only a ${reason}, while listing an empty lane and a new card`, async () => {
    const s = capacitySetup();
    s.teams[0].lanes.push({ id: "ui", standing: true });
    s.cards([card("idea-12", "bug", "Fix picker")]);
    hold(s);
    await s.tick();
    for (const advance of [IDLE_KICK_MIN, 30]) {
      await s.tick(advance);
      const message = capacityMessages(s).at(-1).text;
      assert.match(message, /bug: idea-12 Fix picker\n- ui: Available for a Squad item/);
      assert.doesNotMatch(message, /- art:/);
    }
    assert.equal(capacityMessages(s).length, 2);
  });
}

test("capacity can suggest a free card in a lane whose other card needs the owner", async () => {
  const s = capacitySetup();
  s.cards([
    { ...card("idea-11", "art", "Draw map"), status: "accepted" },
    card("idea-13", "art", "Draw icons"),
    card("idea-12", "bug", "Fix picker"),
  ]);
  s.log("art", "needs-you", "Approve idea-11?");
  await s.tick();
  await s.tick(IDLE_KICK_MIN);
  assert.equal(capacityMessages(s).length, 1);
  assert.match(capacityMessages(s)[0].text, /art: idea-13 Draw icons/);

  s.log("art", "decision", "Approved idea-11");
  await s.tick(30);
  assert.equal(capacityMessages(s).length, 2);
  assert.match(capacityMessages(s)[1].text, /art: idea-11 Draw map/);
});

test("an open lane-wide question holds every card even alongside a card-specific question", async () => {
  const s = capacitySetup();
  s.cards([card("idea-11", "art", "Draw map"), card("idea-13", "art", "Draw icons"), card("idea-12", "bug", "Fix picker")]);
  s.log("art", "needs-you", "Need owner direction before starting");
  s.log("art", "needs-you", "Approve idea-11?");
  await s.tick();
  await s.tick(IDLE_KICK_MIN);
  assert.equal(capacityMessages(s).length, 0);

  s.log("art", "decision", "Approved idea-11 and cleared the lane to start");
  await s.tick(30);
  assert.equal(capacityMessages(s).length, 1);
  assert.match(capacityMessages(s)[0].text, /art: idea-11 Draw map/);
});

test("capacity skips a card named by an agent needs-you label and suggests another card", async () => {
  const s = capacitySetup();
  s.cards([card("idea-11", "art", "Draw map"), card("idea-13", "art", "Draw icons"), card("idea-12", "bug", "Fix picker")]);
  Object.assign(s.agents[2].labels, { "needs-you": "blocked", "needs-you-reason": "Approve idea-11?" });
  await s.tick();
  await s.tick(IDLE_KICK_MIN);
  assert.equal(capacityMessages(s).length, 1);
  assert.match(capacityMessages(s)[0].text, /art: idea-13 Draw icons/);
});

for (const source of ["log", "label"]) {
  for (const release of ["owner reply", "card update"]) {
    test(`a later ${release} releases a capacity card held by a ${source} question`, async () => {
      const s = capacitySetup();
      const held = { ...card("idea-11", "art", "Draw map"), status: "accepted", updatedAt: "2026-12-30T06:00:00Z" };
      const free = card("idea-12", "bug", "Fix picker");
      s.cards([held, free]);
      if (source === "log") s.log("art", "needs-you", "Approve idea-11?");
      else Object.assign(s.agents[2].labels, {
        "needs-you": "blocked", "needs-you-reason": "Approve idea-11?", "needs-you-at": held.updatedAt,
      });
      await s.tick();
      await s.tick(IDLE_KICK_MIN);
      assert.equal(capacityMessages(s).length, 0);

      if (release === "owner reply") s.log("art", "you", "go ahead");
      else s.cards([{ ...held, updatedAt: "2026-12-30T06:01:00Z" }, free]);
      await s.tick(30);
      assert.equal(capacityMessages(s).length, 1);
      assert.match(capacityMessages(s)[0].text, /art: idea-11 Draw map/);
    });
  }
}

test("a lane-wide hub question holds the Squad inbox until the owner replies", async () => {
  const s = capacitySetup();
  s.cards([card("idea-20", "_unassigned", "Squad queue")]);
  s.log("vibesquad", "needs-you", "Need owner direction before starting");
  await s.tick();
  await s.tick(IDLE_KICK_MIN);
  assert.equal(capacityMessages(s).length, 0);

  s.log("vibesquad", "you", "go ahead");
  await s.tick(30);
  assert.equal(capacityMessages(s).length, 1);
  assert.match(capacityMessages(s)[0].text, /Squad inbox: idea-20 Squad queue/);
});

test("the Squad inbox line skips parked, blocked, and owner-held cards", async () => {
  const s = capacitySetup();
  const heldCards = [
    { ...card("idea-20", "_unassigned", "Parked"), status: "parked", parkedAt: "2026-12-30T06:00:00Z" },
    card("idea-21", "_unassigned", "Externally blocked"),
    { ...card("idea-22", "vibesquad", "Owner-held"), status: "accepted" },
  ];
  s.cards([...heldCards, card("idea-23", "_unassigned", "Free")]);
  const need = { type: "needs-you", text: "Approve idea-22?", ts: "2026-12-30T06:00:00Z" };
  const block = { ...need, type: "blocker", text: "idea-21 waits on assets" };
  s.write("logs/vs--vibesquad.jsonl", [block, need].map((entry) => JSON.stringify(entry)).join("\n"), true);
  await s.tick();
  await s.tick(IDLE_KICK_MIN);
  assert.equal(capacityMessages(s).length, 1);
  assert.match(capacityMessages(s)[0].text, /Squad inbox: idea-23 Free/);

  s.cards(heldCards);
  await s.tick(30);
  assert.equal(capacityMessages(s).length, 1);
});

for (const [reason, change, overrides] of [
  ["only one standing lane", (s) => { s.teams[0].lanes[2].standing = false; }],
  ["busy Overlord", (s) => { s.agents[0].status = "running"; }],
  ["Overlord becoming busy before dispatch", () => {}, { freshAgent: async (id) => id === "OV" ? { ...agent("OV", "lead", "vibesquad"), status: "running" } : null }],
  ["busy feature lead", (s) => { s.agents[2].status = "running"; }],
  ["running worker", (s) => { s.agents.push({ ...agent("W", "worker", "art"), status: "running" }); }],
  ["lane-wide owner question", (s) => s.log("art", "needs-you", "Can we proceed?")],
  ["owner-held card with no other lane work", (s) => s.log("art", "needs-you", "Approve idea-11?")],
  ["blocked card", (s) => s.log("art", "blocker", "idea-11 waits for assets")],
  ["blocked task with no other lane work", (s) => {
    s.cards([card("idea-12", "bug", "Fix picker")]);
    s.tasks([{ id: "art-slice", status: "blocked" }], "art");
  }],
  ["parked card", (s) => s.cards([{ ...card("idea-11", "art", "Draw map"), status: "parked", parkedAt: "2026-12-30T06:00:00Z" }, card("idea-12", "bug", "Fix picker")])],
  ["exhausted worker caps", (s) => { delete s.agents[0].provider; }, { cappedFamilies: () => ROLE_PROVIDER_CHAINS.implement }],
  ["capped Overlord", () => {}, { cappedFamilies: () => ["codex"] }],
  ["no open work", (s) => s.cards([])],
]) {
  test(`no capacity nudge with ${reason}`, async () => {
    const s = capacitySetup(overrides);
    change(s);
    await s.tick();
    await s.tick(IDLE_KICK_MIN);
    assert.deepEqual(capacityMessages(s), []);
  });
}
