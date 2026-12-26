import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createConferenceRoom, handleConference, parseSlateItems, slateToInboxRequestId } from "../server/conference-room.mjs";
import { guestSeats } from "../server/council-ask.mjs";
import { readInboxCards } from "../server/inbox.mjs";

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

  assert.deepEqual(parseSlateItems("   "), { items: [], fallback: false });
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

    // Persisted in real inbox.json with the same requestId.
    const stored = readInboxCards(baseHome);
    assert.equal(stored.length, 3);
    assert.ok(stored.every(c => c.requestId === first.data.requestId));
    assert.ok(stored.every(c => c.source === "conference"));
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
