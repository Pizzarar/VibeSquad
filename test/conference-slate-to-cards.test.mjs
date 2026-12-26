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
import { canRetryFinalizer, filterRooms, slateCardTitle } from "../src/conferenceRoomLogic.ts";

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
    assert.ok(stored.every(c => c.teamId === "vibesquad" && c.laneId === "vibesquad"));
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
        if (attempt === 2) return { ok: false, timedOut: true, error: "timed out" };
        // Retry call (attempt 3): returns a valid Slate.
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
    assert.equal(calls.length, 2);
    assert.equal(canRetryFinalizer(firstRound.room), true);

    // Retry finalizer via service (re-runs ONLY the last seat).
    const retried = await service.retryFinalizer(room.id);
    assert.equal(calls.length, 3, "only the last seat should run on retry");
    assert.equal(calls[2].seat, seats[1].model);
    assert.match(calls[2].prompt, /How should undo work\?/);
    assert.match(calls[2].prompt, /Seat 1 recommends keeping undo simple\./);
    assert.match(calls[2].prompt, /Saved context fact: max 12 cards\./);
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
        if (callCount === 2) {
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
    assert.equal(callCount, 3);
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
        if (attempt === 2) return { ok: false, timedOut: true, error: "timed out" };
        // Attempt 3: second room's write-time race
        if (attempt === 3) return { ok: true, text: "Seat 1 second room" };
        if (attempt === 4) return { ok: false, timedOut: true, error: "timed out" };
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
        if (attempt === 2) return { ok: false, timedOut: true, error: "timed out" };
        if (attempt === 3) return { ok: true, text: "AFTER_FINALIZER_REPLY_MARKER" };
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
