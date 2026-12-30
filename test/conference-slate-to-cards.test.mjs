import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createConferenceRoom, handleConference, parseSlateItems, slateToInboxRequestId } from "../server/conference-room.mjs";
import { guestSeats } from "../server/council-ask.mjs";
import { readInboxCards } from "../server/inbox.mjs";
import { canRetryFinalizer, filterRooms, mergeCreatedInboxCards, slateCardTitle } from "../src/conferenceRoomLogic.ts";

const tmpRoot = process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp");

const capOpts = { disabledProviders: [], cappedProviders: [], ignoreDiskCaps: true, guestCliVersion: () => "codex-cli 0.177.3" };
const availableSeats = guestSeats(capOpts).filter(s => s.available);
const seats = availableSeats.length >= 2 ? availableSeats.slice(0, 2) : [availableSeats[0], availableSeats[0]];

function makeHome() {
  return mkdtempSync(join(tmpRoot, "conf-slate-cards-"));
}

async function callApi(service, method, path, body) {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const req = Readable.from(raw ? [Buffer.from(raw)] : []);
  req.method = method;
  req.url = `/__vibesquad/conference/${path}`;
  req.headers = raw ? { "content-type": "application/json" } : {};
  let status = 200;
  let data = null;
  await handleConference(req, {}, {
    owner: true,
    service,
    sendJson: (_res, s, d) => { status = s; data = d; },
    readBody: async () => (raw ? JSON.parse(raw) : {}),
  });
  return { status, data };
}

test("parseSlateItems splits bullets and numbered items, skips placeholders and code fences", () => {
  const slate = [
    "## Decisions",
    "- Keep one repair pass per turn",
    "  with clear feedback on retry",
    "2. Cap deck size at twelve cards",
    "",
    "```md",
    "- not a real item inside a code block",
    "```",
    "",
    "## Where the seats agree",
    "- Both seats want fast feedback",
    "",
    "## Where the seats disagree",
    "- None",
  ].join("\n");

  const parsed = parseSlateItems(slate);
  assert.equal(parsed.fallback, false);
  assert.deepEqual(parsed.items, [
    { text: "Keep one repair pass per turn with clear feedback on retry", section: "Decisions" },
    { text: "Cap deck size at twelve cards", section: "Decisions" },
    { text: "Both seats want fast feedback", section: "Where the models agree" },
  ]);
});

test("parseSlateItems falls back to one card from the whole Slate when there are no clear items", () => {
  const prose = "Keep the core loop tight and reversible. Review every shortcut after one live playtest.";
  const parsed = parseSlateItems(prose);
  assert.equal(parsed.fallback, true);
  assert.deepEqual(parsed.items, [{ text: prose, section: "" }]);

  const onlyPlaceholders = "## Where the seats agree\n- None\n## Where the seats disagree\n- N/A";
  const parsedPlaceholder = parseSlateItems(onlyPlaceholders);
  assert.equal(parsedPlaceholder.fallback, true);
  assert.equal(parsedPlaceholder.items.length, 1);
  assert.equal(parsedPlaceholder.items[0].text, onlyPlaceholders);

  assert.deepEqual(parseSlateItems("   "), { items: [], fallback: false, omitted: 0 });
});

test("parseSlateItems reports omitted count when more than 50 items are present", () => {
  const lines = Array.from({ length: 55 }, (_, i) => `- Task item number ${i + 1}`);
  const parsed = parseSlateItems(lines.join("\n"));
  assert.equal(parsed.fallback, false);
  assert.equal(parsed.items.length, 50);
  assert.equal(parsed.omitted, 5);
});

test("to-inbox creates one Inbox card per Slate item without RiffBot and is idempotent on retry", async () => {
  const baseHome = makeHome();
  try {
    const slate = [
      "## Decisions",
      "- Add a compact timer badge on the header",
      "- Keep undo enabled for reversible edits",
      "## Open questions",
      "- Should phone view collapse the legend by default?",
    ].join("\n");

    const service = createConferenceRoom({ baseHome, capOpts });
    const room = await service.create({ squad: "vibesquad", title: "Header Polish", lineup: seats, slate });

    const first = await callApi(service, "POST", `rooms/${room.id}/to-inbox`);
    assert.equal(first.status, 200);
    assert.equal(first.data.ok, true);
    assert.equal(first.data.replayed, false);
    assert.equal(first.data.fallback, false);
    assert.equal(first.data.requestId, slateToInboxRequestId(room.id, slate));
    assert.equal(first.data.cards.length, 3);

    // Persisted in real inbox.json with the same requestId, pinned to room Squad/lane, clean titles.
    const stored = readInboxCards(baseHome);
    assert.equal(stored.length, 3);
    assert.ok(stored.every(c => c.requestId === first.data.requestId));
    assert.ok(stored.every(c => c.source === "conference"));
    assert.ok(stored.every(c => c.teamId === "vibesquad" && c.laneId === "_unassigned"));
    assert.ok(stored.every(c => !/from conference/i.test(c.title)), "title must be built from item text only");
    assert.equal(stored[0].title, slateCardTitle("Add a compact timer badge on the header"));
    assert.ok(stored[0].text.includes("Add a compact timer badge"));
    assert.ok(stored[0].text.includes(`room:${room.id}`));

    // Pressing twice or retrying after a crash returns the existing cards with zero duplicates.
    const second = await callApi(service, "POST", `rooms/${room.id}/to-inbox`);
    assert.equal(second.status, 200);
    assert.equal(second.data.replayed, true);
    assert.deepEqual(second.data.cards.map(c => c.id), first.data.cards.map(c => c.id));
    assert.equal(readInboxCards(baseHome).length, 3);

    // Editing the Slate changes the deterministic requestId so new cards can be created.
    await service.patch(room.id, { slate: "## Decisions\n- Ship the compact header today" });
    const third = await callApi(service, "POST", `rooms/${room.id}/to-inbox`);
    assert.equal(third.status, 200);
    assert.equal(third.data.replayed, false);
    assert.equal(third.data.cards.length, 1);
    assert.equal(readInboxCards(baseHome).length, 4);
  } finally {
    rmSync(baseHome, { recursive: true, force: true });
  }
});

test("to-inbox makes one card from the whole Slate when there are no clear items", async () => {
  const baseHome = makeHome();
  try {
    const prose = "Hold the layout steady and verify desktop and phone screenshots before merging.";
    const service = createConferenceRoom({ baseHome, capOpts });
    const room = await service.create({ squad: "vibesquad", title: "Layout Check", lineup: seats, slate: prose });

    const res = await callApi(service, "POST", `rooms/${room.id}/to-inbox`);
    assert.equal(res.status, 200);
    assert.equal(res.data.fallback, true);
    assert.equal(res.data.cards.length, 1);
    assert.ok(res.data.cards[0].text.includes(prose));
    assert.equal(readInboxCards(baseHome).length, 1);
  } finally {
    rmSync(baseHome, { recursive: true, force: true });
  }
});

test("to-inbox refuses empty Slate (400) and running round (409), while Graduate to RiffBot still works", async () => {
  const baseHome = makeHome();
  try {
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    const sent = [];
    const service = createConferenceRoom({
      baseHome,
      capOpts,
      runGuest: async () => {
        await hold;
        return { ok: true, text: "Done\n```slate\n- Keep Graduate working\n```" };
      },
      agents: [{ id: "riff-1", labels: { team: "vibesquad", role: "brainstorm", lane: "vibesquad" } }],
      teams: [{ id: "vibesquad", lanes: [{ id: "vibesquad" }] }],
      sendToAgent: async (id, text) => { sent.push({ id, text }); return { ok: true }; },
    });

    const emptyRoom = await service.create({ squad: "vibesquad", title: "Empty", lineup: seats });
    const emptyRes = await callApi(service, "POST", `rooms/${emptyRoom.id}/to-inbox`);
    assert.equal(emptyRes.status, 400);
    assert.match(emptyRes.data.error, /empty/i);

    await service.patch(emptyRoom.id, { slate: "- Ready item" });
    const started = await service.startRound(emptyRoom.id, { message: "Check live round guard" });
    const busyRes = await callApi(service, "POST", `rooms/${emptyRoom.id}/to-inbox`);
    assert.equal(busyRes.status, 409);
    assert.match(busyRes.data.error, /round in progress/i);

    release();
    await started.done;

    // Graduate to RiffBot still works after round finishes.
    const grad = await callApi(service, "POST", `rooms/${emptyRoom.id}/graduate`);
    assert.equal(grad.status, 200);
    assert.equal(grad.data.agentId, "riff-1");
    assert.equal(sent.length, 1);
  } finally {
    rmSync(baseHome, { recursive: true, force: true });
  }
});

test("retry-finalizer re-runs only the last seat with the round's saved context after a timeout or empty Slate", async () => {
  const baseHome = makeHome();
  try {
    const calls = [];
    let attempt = 0;
    const service = createConferenceRoom({
      baseHome,
      capOpts,
      runGuest: async ({ seat, prompt }) => {
        attempt += 1;
        calls.push({ seat: seat.model, prompt });
        if (attempt === 1) return { ok: true, text: "Seat 1 recommends keeping undo simple." };
        if (attempt <= 3) return { ok: false, timedOut: true, error: "timed out" };
        // Manual retry call (attempt 4): returns a valid Slate.
        return {
          ok: true,
          text: "Merged.\n```slate\n## Decisions\n- Keep undo simple and visible\n```",
        };
      },
    });

    const room = await service.create({
      squad: "vibesquad",
      title: "Undo Retry Test",
      lineup: seats,
      docs: [{ name: "brief.md", text: "Saved context fact: max 12 cards.", enabled: true, pinned: false }],
    });

    const firstRound = await service.round(room.id, { message: "How should undo work?" });
    assert.equal(firstRound.room.slate, "");
    assert.equal(firstRound.room.slateFlagged, true);
    assert.equal(firstRound.round.replies.length, 2);
    assert.equal(firstRound.round.replies[1].status, "timeout");
    assert.equal(calls.length, 3);
    assert.equal(canRetryFinalizer(firstRound.room), true);

    // Retry finalizer via service (re-runs ONLY the last seat).
    const retried = await service.retryFinalizer(room.id);
    assert.equal(calls.length, 4, "only the last seat should run on manual retry");
    assert.equal(calls[3].seat, seats[1].model);
    assert.match(calls[3].prompt, /How should undo work\?/);
    assert.match(calls[3].prompt, /Seat 1 recommends keeping undo simple\./);
    assert.match(calls[3].prompt, /Saved context fact: max 12 cards\./);
    assert.equal(retried.room.slateFlagged, false);
    assert.match(retried.room.slate, /Keep undo simple and visible/);
    assert.equal(retried.round.replies.length, 2);
    assert.equal(retried.round.replies[0].text, "Seat 1 recommends keeping undo simple.");
    assert.equal(retried.round.replies[1].status, "ok");
    assert.equal(canRetryFinalizer(retried.room), false);

    // Refuses retry once the last seat succeeded cleanly.
    const alreadyDone = await callApi(service, "POST", `rooms/${room.id}/retry-finalizer`);
    assert.equal(alreadyDone.status, 400);
    assert.match(alreadyDone.data.error, /already wrote/i);
  } finally {
    rmSync(baseHome, { recursive: true, force: true });
  }
});

test("retry-finalizer is refused (409) while a round is running and works after an empty Slate", async () => {
  const baseHome = makeHome();
  try {
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    let callCount = 0;
    const service = createConferenceRoom({
      baseHome,
      capOpts,
      runGuest: async () => {
        callCount += 1;
        if (callCount === 1) {
          await hold;
          return { ok: true, text: "Seat 1 done" };
        }
        if (callCount <= 3) {
          // Finalizer answered without a ```slate block -> empty Slate.
          return { ok: true, text: "Forgot the fenced block" };
        }
        return { ok: true, text: "Fixed.\n```slate\n- Recovered outcome\n```" };
      },
    });

    const room = await service.create({ squad: "vibesquad", title: "Empty Slate Retry", lineup: seats });
    const noRound = await callApi(service, "POST", `rooms/${room.id}/retry-finalizer`);
    assert.equal(noRound.status, 400);

    const started = await service.startRound(room.id, { message: "Check running refusal" });
    const busy = await callApi(service, "POST", `rooms/${room.id}/retry-finalizer`);
    assert.equal(busy.status, 409);
    assert.match(busy.data.error, /round in progress/i);

    release();
    const afterRound = await started.done;
    assert.equal(afterRound.room.slate, "");
    assert.equal(afterRound.room.slateFlagged, true);

    // HTTP endpoint returns 202 and completes with the recovered Slate.
    const retryHttp = await callApi(service, "POST", `rooms/${room.id}/retry-finalizer`);
    assert.equal(retryHttp.status, 202);
    assert.equal(retryHttp.data.ok, true);
    // Wait briefly for the in-process mock runGuest to persist.
    for (let i = 0; i < 40 && service.get(room.id).rounds.at(-1).status === "running"; i++) {
      await new Promise(r => setTimeout(r, 10));
    }
    const finalRoom = service.get(room.id);
    assert.equal(finalRoom.slateFlagged, false);
    assert.match(finalRoom.slate, /Recovered outcome/);
    assert.equal(callCount, 4);
  } finally {
    rmSync(baseHome, { recursive: true, force: true });
  }
});

test("filterRooms searches active and archived rooms across title and Slate text", () => {
  const rooms = [
    { id: "r1", title: "Header Polish", slate: "- Compact timer badge", archived: false },
    { id: "r2", title: "Audio Cue Timing", slate: "- Keep chime soft on retry", archived: true },
    { id: "r3", title: "Save Slot Layout", slate: "- Show three slots side by side", archived: true },
  ];

  assert.equal(filterRooms(rooms, "").length, 3);
  assert.deepEqual(filterRooms(rooms, "audio").map(r => r.id), ["r2"]);
  assert.deepEqual(filterRooms(rooms, "chime retry").map(r => r.id), ["r2"]);
  assert.deepEqual(filterRooms(rooms, "TIMER").map(r => r.id), ["r1"]);
  assert.deepEqual(filterRooms(rooms, "nonexistent").map(r => r.id), []);
});

test("H1: to-inbox pins cards to the room's Squad and lane even when words match another project's lane", async () => {
  const baseHome = makeHome();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = baseHome;
  try {
    writeFileSync(join(baseHome, "teams.json"), JSON.stringify({
      teams: [
        { id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad" }] },
        { id: "other-proj", name: "Other Project", lanes: [{ id: "main-game" }] },
      ],
    }));
    const longItem = "Rebalance combat loot enemies waves crafting economy and progression curves across every difficulty tier so late runs feel fair";
    const slate = `## Decisions\n- ${longItem}`;
    const service = createConferenceRoom({ baseHome, capOpts });
    const room = await service.create({ squad: "vibesquad", title: "Cross-Project Guard", lineup: seats, slate });

    const res = await callApi(service, "POST", `rooms/${room.id}/to-inbox`);
    assert.equal(res.status, 200);
    assert.equal(res.data.cards.length, 1);
    const stored = readInboxCards(baseHome);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].teamId, "vibesquad");
    assert.equal(stored[0].laneId, "vibesquad");
    assert.equal(stored[0].title.endsWith("…"), true, "cut title should end with ellipsis");
    assert.equal(/from conference/i.test(stored[0].title), false);
    assert.equal(stored[0].title, slateCardTitle(longItem));
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    rmSync(baseHome, { recursive: true, force: true });
  }
});

test("H2: retry-finalizer refuses when owner saved a later outcome and re-checks at write time", async () => {
  const baseHome = makeHome();
  try {
    let attempt = 0;
    let holdWrite;
    const waitWrite = new Promise(resolve => { holdWrite = resolve; });
    const service = createConferenceRoom({
      baseHome,
      capOpts,
      runGuest: async () => {
        attempt += 1;
        if (attempt === 1) return { ok: true, text: "Seat 1 draft" };
        if (attempt <= 3) return { ok: false, timedOut: true, error: "timed out" };
        // Attempt 4: second room's write-time race
        if (attempt === 4) return { ok: true, text: "Seat 1 second room" };
        if (attempt <= 6) return { ok: false, timedOut: true, error: "timed out" };
        await waitWrite;
        return { ok: true, text: "Late retry.\n```slate\n- Stale retry slate\n```" };
      },
    });

    // Part 1: owner saves after failure -> canRetryFinalizer is false and server refuses 409.
    const room1 = await service.create({ squad: "vibesquad", title: "Owner Save Guard", lineup: seats });
    await service.round(room1.id, { message: "Write outcome" });
    assert.equal(canRetryFinalizer(service.get(room1.id)), true);

    const saved = await service.patch(room1.id, { slate: "## Decisions\n- Owner wrote this manually" });
    assert.equal(canRetryFinalizer(saved), false);
    const refused = await callApi(service, "POST", `rooms/${room1.id}/retry-finalizer`);
    assert.equal(refused.status, 409);
    assert.match(refused.data.error, /edited by the owner/i);
    assert.match(service.get(room1.id).slate, /Owner wrote this manually/);

    // Part 2: owner save lands on disk while retry is in flight -> write-time check preserves owner slate.
    const room2 = await service.create({ squad: "vibesquad", title: "Write-Time Race", lineup: seats });
    await service.round(room2.id, { message: "Race test" });
    const retryRun = await service.startRetryFinalizer(room2.id);
    const storePath = join(baseHome, "conference-rooms.json");
    const store = JSON.parse(readFileSync(storePath, "utf8"));
    const target = store.rooms.find(r => r.id === room2.id);
    target.slate = "## Decisions\n- Saved while retry was running";
    target.slateEditedAt = new Date(Date.now() + 5000).toISOString();
    target.slateEditedAfterRound = target.rounds.at(-1).roundId;
    writeFileSync(storePath, JSON.stringify(store));
    holdWrite();
    await retryRun.done;

    const after = service.get(room2.id);
    assert.match(after.slate, /Saved while retry was running/);
    assert.doesNotMatch(after.slate, /Stale retry slate/);
  } finally {
    rmSync(baseHome, { recursive: true, force: true });
  }
});

test("H1: to-inbox resolves hub lane for team id != lane id, team id == lane id, and Squad with no hub lane", async () => {
  const baseHome = makeHome();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = baseHome;
  try {
    writeFileSync(join(baseHome, "teams.json"), JSON.stringify({
      teams: [
        { id: "team-alpha", name: "Alpha", lanes: [{ id: "alpha", hub: true }, { id: "alpha-ui" }] },
        { id: "team-beta", name: "Beta", lanes: [{ id: "team-beta" }, { id: "beta-ui" }] },
        { id: "team-nohub", name: "No Hub", lanes: [{ id: "feature-x" }, { id: "feature-y" }] },
        { id: "team-removed-hub", name: "Removed Hub", lanes: [{ id: "old-hub", hub: true, state: "removed" }, { id: "feature-z" }] },
      ],
    }));

    const service = createConferenceRoom({ baseHome, capOpts });
    const slate = "## Decisions\n- Keep the main flow simple";

    // Case 1: team id ("team-alpha") differs from explicit hub lane id ("alpha").
    const alphaRoom = await service.create({ squad: "team-alpha", title: "Alpha Room", lineup: seats, slate });
    const alphaRes = await callApi(service, "POST", `rooms/${alphaRoom.id}/to-inbox`);
    assert.equal(alphaRes.status, 200);
    assert.equal(alphaRes.data.cards[0].teamId, "team-alpha");
    assert.equal(alphaRes.data.cards[0].laneId, "alpha");

    // Case 2: team id ("team-beta") matches implicit hub lane id ("team-beta").
    const betaRoom = await service.create({ squad: "team-beta", title: "Beta Room", lineup: seats, slate });
    const betaRes = await callApi(service, "POST", `rooms/${betaRoom.id}/to-inbox`);
    assert.equal(betaRes.status, 200);
    assert.equal(betaRes.data.cards[0].teamId, "team-beta");
    assert.equal(betaRes.data.cards[0].laneId, "team-beta");

    // Case 3: Squad with no hub lane stays inside its own Squad under _unassigned (never leaks to another Squad).
    const noHubRoom = await service.create({ squad: "team-nohub", title: "No Hub Room", lineup: seats, slate: "## Decisions\n- Discuss alpha feature-y work" });
    const noHubRes = await callApi(service, "POST", `rooms/${noHubRoom.id}/to-inbox`);
    assert.equal(noHubRes.status, 200);
    assert.equal(noHubRes.data.cards[0].teamId, "team-nohub");
    assert.equal(noHubRes.data.cards[0].laneId, "_unassigned");

    // Case 4: Squad whose hub lane was removed also stays inside its own Squad under _unassigned.
    const removedHubRoom = await service.create({ squad: "team-removed-hub", title: "Removed Hub Room", lineup: seats, slate });
    const removedHubRes = await callApi(service, "POST", `rooms/${removedHubRoom.id}/to-inbox`);
    assert.equal(removedHubRes.status, 200);
    assert.equal(removedHubRes.data.cards[0].teamId, "team-removed-hub");
    assert.equal(removedHubRes.data.cards[0].laneId, "_unassigned");

    const stored = readInboxCards(baseHome);
    assert.equal(stored.length, 4);
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    rmSync(baseHome, { recursive: true, force: true });
  }
});

test("M1: to-inbox ignores caller-supplied requestId and always uses slateToInboxRequestId", async () => {
  const baseHome = makeHome();
  try {
    const slate = "## Decisions\n- One card set per room Slate\n- Ignore caller request IDs";
    const service = createConferenceRoom({ baseHome, capOpts });
    const room = await service.create({ squad: "vibesquad", title: "Idempotency Key", lineup: seats, slate });
    const expectedId = slateToInboxRequestId(room.id, slate);

    const first = await callApi(service, "POST", `rooms/${room.id}/to-inbox`, { requestId: "caller-id-one" });
    assert.equal(first.status, 200);
    assert.equal(first.data.replayed, false);
    assert.equal(first.data.requestId, expectedId);
    assert.equal(first.data.cards.length, 2);

    const second = await callApi(service, "POST", `rooms/${room.id}/to-inbox`, { requestId: "caller-id-two" });
    assert.equal(second.status, 200);
    assert.equal(second.data.replayed, true);
    assert.equal(second.data.requestId, expectedId);
    assert.deepEqual(second.data.cards.map(c => c.id), first.data.cards.map(c => c.id));
    assert.equal(readInboxCards(baseHome).length, 2);
  } finally {
    rmSync(baseHome, { recursive: true, force: true });
  }
});

test("L2: canRetryFinalizer agrees with server on latest.slateParseOk", async () => {
  const baseHome = makeHome();
  try {
    const service = createConferenceRoom({
      baseHome,
      capOpts,
      runGuest: async () => ({ ok: true, text: "Recovered.\n```slate\n- Fresh outcome\n```" }),
    });
    const room = await service.create({
      squad: "vibesquad",
      title: "Parse Flag Parity",
      lineup: seats,
      slate: "## Decisions\n- Valid slate",
    });

    // Seed a finished round where reply is ok, slate is non-empty, slateFlagged is false, but slateParseOk is false.
    const storePath = join(baseHome, "conference-rooms.json");
    const store = JSON.parse(readFileSync(storePath, "utf8"));
    const target = store.rooms.find(r => r.id === room.id);
    const roundId = "r-parse-false";
    target.slateFlagged = false;
    target.rounds.push({
      roundId,
      ts: new Date().toISOString(),
      owner: "Check parity",
      status: "done",
      slateBefore: target.slate,
      slateAfter: target.slate,
      slateParseOk: false,
      replies: seats.map((seat, seatIndex) => ({
        seatIndex,
        seat,
        status: "ok",
        text: "Done",
        usage: { inputTokens: 1, outputTokens: 1, costUsd: null },
      })),
    });
    writeFileSync(storePath, JSON.stringify(store));

    const before = service.get(room.id);
    assert.equal(canRetryFinalizer(before), true, "client must treat slateParseOk:false as retryable");

    const retryRes = await callApi(service, "POST", `rooms/${room.id}/retry-finalizer`);
    assert.equal(retryRes.status, 202, "server must agree slateParseOk:false is retryable");
    for (let i = 0; i < 40 && service.get(room.id).rounds.at(-1).status === "running"; i++) {
      await new Promise(r => setTimeout(r, 10));
    }

    const after = service.get(room.id);
    assert.equal(after.rounds.at(-1).slateParseOk, true);
    assert.equal(canRetryFinalizer(after), false, "client must treat slateParseOk:true as not retryable");
    const refused = await callApi(service, "POST", `rooms/${room.id}/retry-finalizer`);
    assert.equal(refused.status, 400, "server must agree slateParseOk:true is not retryable");
  } finally {
    rmSync(baseHome, { recursive: true, force: true });
  }
});

test("to-inbox creates items over 50 via once-only 'rest' batch and preserves full itemText", async () => {
  const baseHome = makeHome();
  try {
    const longFirst = "Rework the whole onboarding flow with clear inline explanations so a brand new owner can complete every single step without guessing or leaving the page";
    const lines = [
      "## Decisions",
      ...Array.from({ length: 60 }, (_, i) => (i === 0 ? `- ${longFirst}` : `- Item ${i + 1}: keep labels clear and reversible`)),
    ];
    const slate = lines.join("\n");
    const service = createConferenceRoom({ baseHome, capOpts });
    const room = await service.create({ squad: "vibesquad", title: "Sixty Items", lineup: seats, slate });

    const first = await callApi(service, "POST", `rooms/${room.id}/to-inbox`, { requestId: "ignored-1" });
    assert.equal(first.status, 200);
    assert.equal(first.data.batch, "first");
    assert.equal(first.data.replayed, false);
    assert.equal(first.data.total, 60);
    assert.equal(first.data.omitted, 10);
    assert.equal(first.data.remaining, 10);
    assert.equal(first.data.cards.length, 50);
    assert.equal(first.data.requestId, slateToInboxRequestId(room.id, slate));
    assert.equal(first.data.cards[0].itemText, longFirst, "full itemText must not be truncated");
    assert.equal(first.data.cards[0].title.endsWith("…"), true, "stored Inbox title stays clipped");

    const rest = await callApi(service, "POST", `rooms/${room.id}/to-inbox`, { batch: "rest", requestId: "ignored-2" });
    assert.equal(rest.status, 200);
    assert.equal(rest.data.batch, "rest");
    assert.equal(rest.data.replayed, false);
    assert.equal(rest.data.remaining, 0);
    assert.equal(rest.data.cards.length, 10);
    assert.equal(rest.data.requestId, slateToInboxRequestId(room.id, slate, "rest"));
    assert.match(rest.data.cards[0].itemText, /^Item 51:/);
    assert.match(rest.data.cards[9].itemText, /^Item 60:/);

    // Repeating both batches (even with different requestIds) creates zero duplicates.
    const firstReplay = await callApi(service, "POST", `rooms/${room.id}/to-inbox`, { requestId: "ignored-3" });
    const restReplay = await callApi(service, "POST", `rooms/${room.id}/to-inbox`, { batch: "rest", requestId: "ignored-4" });
    assert.equal(firstReplay.data.replayed, true);
    assert.equal(restReplay.data.replayed, true);
    assert.equal(readInboxCards(baseHome).length, 60);

    // Invalid batch and rest on <=50 items return 400.
    const badBatch = await callApi(service, "POST", `rooms/${room.id}/to-inbox`, { batch: "middle" });
    assert.equal(badBatch.status, 400);
    const smallRoom = await service.create({ squad: "vibesquad", title: "Small", lineup: seats, slate: "- Only one" });
    const noRest = await callApi(service, "POST", `rooms/${smallRoom.id}/to-inbox`, { batch: "rest" });
    assert.equal(noRest.status, 400);
  } finally {
    rmSync(baseHome, { recursive: true, force: true });
  }
});

test("M1 & M2: retry-finalizer uses only the round's original doc set and replies before the finalizer", async () => {
  const baseHome = makeHome();
  try {
    const threeSeats = availableSeats.length >= 3 ? availableSeats.slice(0, 3) : [seats[0], seats[1], seats[0]];
    const calls = [];
    let attempt = 0;
    const service = createConferenceRoom({
      baseHome,
      capOpts,
      runGuest: async ({ prompt }) => {
        attempt += 1;
        calls.push(prompt);
        if (attempt === 1) return { ok: true, text: "BEFORE_FINALIZER_REPLY_MARKER" };
        if (attempt <= 3) return { ok: false, timedOut: true, error: "timed out" };
        if (attempt === 4) return { ok: true, text: "AFTER_FINALIZER_REPLY_MARKER" };
        return { ok: true, text: "Retried.\n```slate\n- Clean retry\n```" };
      },
    });

    const room = await service.create({
      squad: "vibesquad",
      title: "Docs and Seat Order",
      lineup: threeSeats,
      finalizer: 1,
      docs: [{ name: "orig.md", text: "ORIGINAL_DOC_MARKER", enabled: true, pinned: false }],
    });
    await service.round(room.id, { message: "Check doc and reply scope" });

    // Add both a normal doc and a pinned doc AFTER the failed round.
    await service.changeDoc(room.id, { input: { name: "later.md", text: "LATER_DOC_MARKER", enabled: true, pinned: false } });
    await service.changeDoc(room.id, { input: { name: "later-pinned.md", text: "LATER_PINNED_MARKER", enabled: true, pinned: true } });

    await service.retryFinalizer(room.id);
    const retryPrompt = calls.at(-1);
    assert.match(retryPrompt, /ORIGINAL_DOC_MARKER/);
    assert.doesNotMatch(retryPrompt, /LATER_DOC_MARKER/);
    assert.doesNotMatch(retryPrompt, /LATER_PINNED_MARKER/);
    assert.match(retryPrompt, /BEFORE_FINALIZER_REPLY_MARKER/);
    assert.doesNotMatch(retryPrompt, /AFTER_FINALIZER_REPLY_MARKER/);
  } finally {
    rmSync(baseHome, { recursive: true, force: true });
  }
});

test("rn-7470e01e5a14 M1: batch 'rest' refuses when Slate changed after 'first' and succeeds after re-running 'first'", async () => {
  const baseHome = makeHome();
  try {
    const makeSlate = (prefix, count = 60) => [
      "## Decisions",
      ...Array.from({ length: count }, (_, i) => `- ${prefix} item ${i + 1}`),
    ].join("\n");
    const slateA = makeSlate("Alpha");
    const slateB = makeSlate("Beta");
    const service = createConferenceRoom({ baseHome, capOpts });
    const room = await service.create({ squad: "vibesquad", title: "Rest Hash Binding", lineup: seats, slate: slateA });

    const first = await callApi(service, "POST", `rooms/${room.id}/to-inbox`, { batch: "first" });
    assert.equal(first.status, 200);
    assert.equal(first.data.cards.length, 50);
    assert.equal(service.get(room.id).slateInboxFirst?.requestId, slateToInboxRequestId(room.id, slateA));

    // Another tab edits the Slate before 'rest' runs (same item count, different text).
    await service.patch(room.id, { slate: slateB });
    const mismatched = await callApi(service, "POST", `rooms/${room.id}/to-inbox`, { batch: "rest" });
    assert.equal(mismatched.status, 409);
    assert.match(mismatched.data.error, /outcome changed/i);
    assert.equal(readInboxCards(baseHome).length, 50);

    // Shorter edited Slate also returns 409 (not 400).
    await service.patch(room.id, { slate: "- Only one item now" });
    const shorterMismatch = await callApi(service, "POST", `rooms/${room.id}/to-inbox`, { batch: "rest" });
    assert.equal(shorterMismatch.status, 409);
    assert.equal(readInboxCards(baseHome).length, 50);

    // Re-running 'first' on slateB binds the room to slateB, so 'rest' now succeeds cleanly.
    await service.patch(room.id, { slate: slateB });
    const firstB = await callApi(service, "POST", `rooms/${room.id}/to-inbox`, { batch: "first" });
    assert.equal(firstB.status, 200);
    assert.equal(firstB.data.cards.length, 50);
    const restB = await callApi(service, "POST", `rooms/${room.id}/to-inbox`, { batch: "rest" });
    assert.equal(restB.status, 200);
    assert.equal(restB.data.cards.length, 10);
    assert.match(restB.data.cards[0].itemText, /^Beta item 51/);
    assert.equal(readInboxCards(baseHome).length, 110);
  } finally {
    rmSync(baseHome, { recursive: true, force: true });
  }
});

test("rn-7470e01e5a14 L1: batch 'rest' refuses before first batch cards exist in Inbox", async () => {
  const baseHome = makeHome();
  try {
    const slate = ["## Decisions", ...Array.from({ length: 60 }, (_, i) => `- Item ${i + 1}`)].join("\n");
    const service = createConferenceRoom({ baseHome, capOpts });
    const room = await service.create({ squad: "vibesquad", title: "Rest Requires First", lineup: seats, slate });

    const beforeFirst = await callApi(service, "POST", `rooms/${room.id}/to-inbox`, { batch: "rest" });
    assert.equal(beforeFirst.status, 409);
    assert.match(beforeFirst.data.error, /first batch/i);
    assert.equal(readInboxCards(baseHome).length, 0);

    // After first batch succeeds, removing its cards from Inbox also causes 'rest' to refuse.
    const first = await callApi(service, "POST", `rooms/${room.id}/to-inbox`, { batch: "first" });
    assert.equal(first.status, 200);
    assert.equal(readInboxCards(baseHome).length, 50);

    writeFileSync(join(baseHome, "inbox.json"), JSON.stringify([]));
    const afterDelete = await callApi(service, "POST", `rooms/${room.id}/to-inbox`, { batch: "rest" });
    assert.equal(afterDelete.status, 409);
    assert.match(afterDelete.data.error, /first batch/i);
    assert.equal(readInboxCards(baseHome).length, 0);
  } finally {
    rmSync(baseHome, { recursive: true, force: true });
  }
});

test("rn-7470e01e5a14 L2: to-inbox falls back to _unassigned when teams registry is empty or missing", async () => {
  const baseHome = makeHome();
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = baseHome;
  try {
    const slate = "## Decisions\n- Keep unassigned when registry is empty";
    const emptyRoot = makeHome();
    const missingRoot = makeHome();
    try {
      writeFileSync(join(emptyRoot, "teams.json"), JSON.stringify({ teams: [] }));
      const service = createConferenceRoom({ baseHome, capOpts, rootDir: emptyRoot });

      const roomEmpty = await service.create({ squad: "team-empty", title: "Empty Registry", lineup: seats, slate });
      const resEmpty = await service.toInbox(roomEmpty.id, { rootDir: emptyRoot });
      assert.equal(resEmpty.cards[0].teamId, "team-empty");
      assert.equal(resEmpty.cards[0].laneId, "_unassigned");

      const serviceMissing = createConferenceRoom({ baseHome, capOpts, teams: [] });
      const roomMissing = await serviceMissing.create({ squad: "team-missing", title: "Missing Registry", lineup: seats, slate });
      const resMissing = await callApi(serviceMissing, "POST", `rooms/${roomMissing.id}/to-inbox`);
      assert.equal(resMissing.status, 200);
      assert.equal(resMissing.data.cards[0].teamId, "team-missing");
      assert.equal(resMissing.data.cards[0].laneId, "_unassigned");

      // Also verify missing teams.json path (rootDir with no teams.json).
      const serviceNoFile = createConferenceRoom({ baseHome, capOpts, rootDir: missingRoot });
      const roomNoFile = await serviceNoFile.create({ squad: "team-nofile", title: "No File", lineup: seats, slate });
      const resNoFile = await serviceNoFile.toInbox(roomNoFile.id, { rootDir: missingRoot });
      assert.equal(resNoFile.cards[0].teamId, "team-nofile");
      assert.equal(resNoFile.cards[0].laneId, "_unassigned");
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true });
      rmSync(missingRoot, { recursive: true, force: true });
    }
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    rmSync(baseHome, { recursive: true, force: true });
  }
});

test("rn-7470e01e5a14 L3: mergeCreatedInboxCards appends rest batch, dedupes by id, and keeps remaining at 0", () => {
  const firstCards = Array.from({ length: 50 }, (_, i) => ({ id: `idea-${i + 1}`, title: `Item ${i + 1}` }));
  const restCards = [
    { id: "idea-50", title: "Duplicate boundary" },
    ...Array.from({ length: 10 }, (_, i) => ({ id: `idea-${i + 51}`, title: `Item ${i + 51}` })),
  ];
  const afterFirst = mergeCreatedInboxCards(
    null,
    { cards: firstCards, replayed: false, fallback: false, omitted: 10, remaining: 10 },
    "first",
  );
  assert.equal(afterFirst.cards.length, 50);
  assert.equal(afterFirst.remaining, 10);

  const afterRest = mergeCreatedInboxCards(
    afterFirst,
    { cards: restCards, replayed: false, fallback: false, omitted: 0, remaining: 0 },
    "rest",
  );
  assert.equal(afterRest.cards.length, 60);
  assert.equal(afterRest.cards[0].id, "idea-1");
  assert.equal(afterRest.cards[49].id, "idea-50");
  assert.equal(afterRest.cards[50].id, "idea-51");
  assert.equal(afterRest.cards[59].id, "idea-60");
  assert.equal(afterRest.remaining, 0);
  assert.equal(afterRest.omitted, 0);
  assert.equal(afterRest.replayed, false);

  const replayedRest = mergeCreatedInboxCards(
    { ...afterFirst, replayed: true },
    { cards: restCards.slice(1), replayed: true, fallback: false, omitted: 0, remaining: 0 },
    "rest",
  );
  assert.equal(replayedRest.cards.length, 60);
  assert.equal(replayedRest.replayed, true);
  assert.equal(replayedRest.remaining, 0);

  const freshCreatedRest = mergeCreatedInboxCards(
    { ...afterFirst, replayed: true },
    { cards: restCards.slice(1), replayed: false, fallback: false, omitted: 0, remaining: 0 },
    "rest",
  );
  assert.equal(freshCreatedRest.replayed, false);
});

test("rn-7470e01e5a14 L4: retry-finalizer for legacy round without docIds excludes later-pinned docs and persists docIds", async () => {
  const baseHome = makeHome();
  try {
    const prompts = [];
    const service = createConferenceRoom({
      baseHome,
      capOpts,
      runGuest: async ({ prompt }) => {
        prompts.push(prompt);
        return { ok: true, text: "Recovered.\n```slate\n- Legacy retry ok\n```" };
      },
    });
    const room = await service.create({
      squad: "vibesquad",
      title: "Legacy DocIds",
      lineup: seats,
      docs: [
        { name: "orig.md", text: "LEGACY_ORIG_DOC", enabled: true, pinned: false },
        { name: "later-pinned.md", text: "LEGACY_LATER_PINNED", enabled: true, pinned: true },
      ],
    });

    // Seed a legacy finished round with no docIds field: orig was sent in this round; later-pinned was pinned after it.
    const storePath = join(baseHome, "conference-rooms.json");
    const store = JSON.parse(readFileSync(storePath, "utf8"));
    const target = store.rooms.find(r => r.id === room.id);
    const roundId = "legacy-r1";
    const origDoc = target.docs.find(d => d.name === "orig.md");
    const laterPinned = target.docs.find(d => d.name === "later-pinned.md");
    origDoc.sentInRound = roundId;
    laterPinned.sentInRound = null;
    target.slateFlagged = true;
    target.rounds.push({
      roundId,
      ts: new Date().toISOString(),
      owner: "Legacy pitch",
      status: "done",
      slateBefore: "",
      slateAfter: "",
      slateParseOk: false,
      replies: [
        { seatIndex: 0, seat: seats[0], status: "ok", text: "Seat 1 legacy reply", usage: { inputTokens: 1, outputTokens: 1, costUsd: null } },
        { seatIndex: 1, seat: seats[1], status: "error", error: "timed out", timedOut: true, text: "", usage: { inputTokens: 0, outputTokens: 0, costUsd: null } },
      ],
    });
    writeFileSync(storePath, JSON.stringify(store));

    await service.retryFinalizer(room.id);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /LEGACY_ORIG_DOC/);
    assert.doesNotMatch(prompts[0], /LEGACY_LATER_PINNED/);

    const after = service.get(room.id);
    assert.deepEqual(after.rounds.at(-1).docIds, [origDoc.id]);
  } finally {
    rmSync(baseHome, { recursive: true, force: true });
  }
});
