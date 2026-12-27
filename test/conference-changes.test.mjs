import "./setup/hermetic.mjs";
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guestSeats } from "../server/council-ask.mjs";
import { createConferenceRoom } from "../server/conference-room.mjs";
import {
  buildChangesPrompt,
  buildFallbackChanges,
  extractRoomChanges,
  friendlyModelName,
  makeCardId,
  mergeChangeMarks,
  reconcileMarks,
  validateChangesPayload,
} from "../server/conference-changes.mjs";
import { getLocalToken } from "../server/auth.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";

const caps = () => ({ disabledProviders: [], cappedProviders: [], ignoreDiskCaps: true, guestCliVersion: () => "codex-cli 0.177.3" });
const availableSeats = guestSeats(caps()).filter(s => s.available);
const seatA = availableSeats.find(s => s.model === "claude-sonnet-5-5") ?? availableSeats[0];
const seatB = availableSeats.find(s => s.model === "gpt-6.2-sol") ?? availableSeats[1] ?? availableSeats[0];
const lineup = [seatA, seatB];
const teams = [{ id: "efi", name: "EFI", lanes: [{ id: "efi", name: "Hub", isHub: true }] }];
const riffBot = { id: "rn-efi-riff", team: "efi", lane: "efi", role: "brainstorm", title: "Buddy", status: "running", cwd: "/tmp/efi" };

let opts, service, sends;
beforeEach(() => {
  sends = [];
  opts = {
    baseHome: mkdtempSync(join(tmpdir(), "conf-changes-")),
    capOpts: caps(),
    teams,
    agents: [riffBot],
    runGuest: async ({ seat }) => ({
      ok: true,
      text: `${seat.label} answer\n\n\`\`\`slate\n## Decisions\n- Move context panel to toolbar\n\n## Where the seats disagree\n- Split view vs single column (Seat 1 vs Seat 2)\n\n## Open questions\n- Should mobile start on card 1?\n\`\`\``,
    }),
    sendToAgent: async (...args) => { sends.push(args); return { ok: true }; },
  };
  service = createConferenceRoom(opts);
});

const stored = () => JSON.parse(readFileSync(join(opts.baseHome, "conference-rooms.json"), "utf8")).rooms;

const middleware = createVibesquadMiddleware(process.env.VIBESQUAD_HOME, {
  get conferenceRoom() { return service; },
  verifyAgent: async ({ id }) => ({ id, team: "efi", role: "lead" }),
});
const srv = http.createServer((req, res) => middleware(req, res, () => { res.writeHead(404).end(); }));
await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
after(() => new Promise(resolve => srv.close(resolve)));

const ownerHeaders = { "x-vibesquad-token": getLocalToken() };
async function call(method, path, body, headers = ownerHeaders) {
  const res = await fetch(`http://127.0.0.1:${srv.address().port}/__vibesquad/conference/${path}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, ...(await res.json()) };
}

test("changes routes are owner-only and enforce HTTP methods", async () => {
  const room = await service.create({ title: "Story Redux", squad: "efi", lineup, slate: "## Decisions\n- Keep short intro" });
  for (const [method, path] of [
    ["GET", `rooms/${room.id}/changes`],
    ["POST", `rooms/${room.id}/changes/generate`],
    ["PATCH", `rooms/${room.id}/changes/marks`],
  ]) {
    assert.equal((await call(method, path, undefined, {})).status, 403, `${method} ${path}`);
  }
  assert.equal((await call("POST", `rooms/${room.id}/changes`)).status, 405);
  assert.equal((await call("GET", `rooms/${room.id}/changes/generate`)).status, 405);
  assert.equal((await call("POST", `rooms/${room.id}/changes/marks`, { roomNote: "hi" })).status, 405);
});

test("validateChangesPayload enforces strict schema, safe pictures, model names, defaults, and stable IDs", () => {
  const room = {
    lineup,
    pendingImages: [{ id: "img-pending-1", name: "pending.png" }],
    rounds: [{ roundId: "r1", images: [{ id: "img-round-1", name: "wireframe.png" }] }],
  };
  const hostile = `<script>alert(1)</script> <svg onload="alert(2)"> javascript:alert(3)`;
  const raw = [
    "```json",
    JSON.stringify({
      cards: [
        {
          id: "c1",
          section: "UI",
          title: `Swap ${hostile}`,
          today: "",
          change: `Use toolbar panel ${hostile}`,
          why: "Less layout shift",
          size: "xl",
          modelsFor: ["Seat 1", "seat 2", seatA.label],
          picture: { kind: "image", imageId: "img-round-1", caption: "New layout", html: "<b>bad</b>", url: "javascript:alert(1)" },
        },
        {
          id: "c2",
          section: "UI",
          title: "Bogus image fallback",
          today: "Fixed sidebar",
          change: "Drawer",
          why: "Mobile room",
          size: "S",
          modelsFor: ["Seat 1"],
          modelsAgainst: ["Seat 2"],
          picture: { kind: "image", imageId: "does-not-exist", caption: "nope" },
        },
        {
          id: "c3",
          section: "Flow",
          title: "Evil picture kind",
          today: "One step",
          change: "Three steps",
          why: "Clearer",
          size: "L",
          modelsFor: [seatA.label],
          picture: { kind: "svg", svg: "<svg onload=alert(1)></svg>" },
        },
        {
          id: "c4",
          section: "Flow",
          title: "Valid steps and pending image",
          today: "Manual",
          change: "Guided",
          why: "Faster",
          size: "M",
          modelsFor: [seatA.label],
          picture: { kind: "steps", items: ["Step 1", "Step 2", "Step 3", "Step 4", "Step 5", "Step 6"] },
        },
        {
          id: "c5",
          section: "Architecture",
          title: "Map picture",
          today: "Flat",
          change: "Layered",
          why: "Simpler",
          size: "M",
          modelsFor: [seatA.label],
          picture: { kind: "map", nodes: ["Input", "Validate", "Save"] },
        },
        {
          id: "c6",
          section: "Tradeoff",
          title: "Split picture",
          today: "Unknown",
          change: "Pick one",
          why: "Disagreement",
          size: "M",
          modelsFor: ["Seat 1"],
          modelsAgainst: ["Seat 2"],
          picture: { kind: "split", leftLabel: "Fast", leftText: "Ship now", rightLabel: "Deep", rightText: "Polish first", style: "color:red" },
        },
      ],
      questions: [
        { prompt: `Allow ${hostile}?`, choices: ["Yes", "No", "Yes"], cardId: "c1" },
        { prompt: "Orphan question", choices: ["A", "B"], cardId: "missing-id" },
      ],
    }),
    "```",
  ].join("\n");

  const result = validateChangesPayload(raw, room);
  assert.equal(result.cards.length, 6);

  // Hostile strings are kept verbatim as plain text data (not executed or mangled).
  assert.ok(result.cards[0].title.includes("<script>alert(1)</script>"));
  assert.ok(result.cards[0].change.includes('<svg onload="alert(2)">'));
  assert.ok(result.cards[0].change.includes("javascript:alert(3)"));
  // Empty today defaults to "Not stated", invalid size defaults to "M".
  assert.equal(result.cards[0].today, "Not stated");
  assert.equal(result.cards[0].size, "M");
  // Seat numbers map to friendly model names and dedupe.
  assert.deepEqual(result.cards[0].modelsFor, [friendlyModelName(seatA.label), friendlyModelName(seatB.label)]);
  // Valid room image is allowed; extra injected fields are dropped.
  assert.deepEqual(result.cards[0].picture, { kind: "image", imageId: "img-round-1", caption: "New layout" });

  // Bogus imageId falls back safely to swap.
  assert.deepEqual(result.cards[1].picture, { kind: "swap", before: "Fixed sidebar", after: "Drawer" });
  assert.equal(result.cards[1].split, true);
  assert.deepEqual(result.cards[1].modelsAgainst, [friendlyModelName(seatB.label)]);

  // Invalid picture kind falls back safely to swap.
  assert.deepEqual(result.cards[2].picture, { kind: "swap", before: "One step", after: "Three steps" });

  // Steps capped to 5.
  assert.equal(result.cards[3].picture.kind, "steps");
  assert.equal(result.cards[3].picture.items.length, 5);

  // Map preserved.
  assert.deepEqual(result.cards[4].picture, { kind: "map", nodes: ["Input", "Validate", "Save"] });

  // Split preserved, extra `style` stripped.
  assert.deepEqual(result.cards[5].picture, {
    kind: "split",
    leftLabel: "Fast",
    leftText: "Ship now",
    rightLabel: "Deep",
    rightText: "Polish first",
  });

  // Questions deduplicate choices and map raw card id -> stable card id.
  assert.equal(result.questions.length, 2);
  assert.deepEqual(result.questions[0].choices, ["Yes", "No"]);
  assert.equal(result.questions[0].cardId, result.cards[0].id);
  assert.equal(result.questions[1].cardId, undefined);

  // Pending image IDs are accepted too.
  const pendingCheck = validateChangesPayload(JSON.stringify({
    cards: [{ section: "UI", title: "Pending img", change: "Show", picture: { kind: "image", imageId: "img-pending-1" } }],
  }), room);
  assert.deepEqual(pendingCheck.cards[0].picture, { kind: "image", imageId: "img-pending-1" });

  // Stable deterministic IDs across repeated validations.
  const second = validateChangesPayload(raw, room);
  assert.deepEqual(second.cards.map(c => c.id), result.cards.map(c => c.id));
  assert.deepEqual(second.questions.map(q => q.id), result.questions.map(q => q.id));

  // Duplicate section+title in the same payload are deduplicated cleanly.
  const used = new Set();
  const id1 = makeCardId("UI", "Same Title", used);
  const id2 = makeCardId("ui", "same   title!", used);
  assert.notEqual(id1, id2);
});

test("validateChangesPayload rejects malformed JSON, non-objects, missing cards, and empty cards", () => {
  for (const bad of ["", "not json", "[]", "null", "42", JSON.stringify({ questions: [] }), JSON.stringify({ cards: [] }), JSON.stringify({ cards: [{}] })]) {
    assert.throws(() => validateChangesPayload(bad, { lineup }));
  }
});

test("bad JSON, extractor error, and timeout fall back cleanly to Slate points and preserve marks", async () => {
  const slate = [
    "## Decisions",
    "- Shorten the intro chapter",
    "- Keep the rival introduction",
    "## Where the seats disagree",
    "- One timeline vs branching chapters (Seat 1 vs Seat 2)",
    "## Open questions",
    "- Keep the epilogue?",
  ].join("\n");
  const room = await service.create({ title: "Story Redux", squad: "efi", lineup, slate });

  // Save a mark before generation.
  const initial = await call("GET", `rooms/${room.id}/changes`);
  assert.equal(initial.needsGenerate, true);
  assert.equal(initial.changes.source, "fallback");
  assert.ok(initial.changes.cards.length >= 3);
  const firstCardId = initial.changes.cards[0].id;
  const firstQId = initial.changes.questions[0].id;
  await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardId: firstCardId,
    mark: "keep",
    note: "Definitely keep this",
  });
  await call("PATCH", `rooms/${room.id}/changes/marks`, {
    questionId: firstQId,
    choice: "Yes",
    answer: "Keep it brief",
  });

  // 1. Bad JSON fallback.
  opts.runExtractor = async () => "totally not json {{{";
  const badJson = await call("POST", `rooms/${room.id}/changes/generate`);
  assert.equal(badJson.status, 200);
  assert.equal(badJson.changes.source, "fallback");
  assert.ok(badJson.changes.error);
  assert.ok(badJson.changes.cards.length >= 3);
  assert.equal(badJson.changes.marks.cards[firstCardId].mark, "keep");
  assert.equal(badJson.changes.marks.questions[firstQId].choice, "Yes");

  // Disagreement card preserved as split, honest fallback omits today/why/size/picture and seat numbers.
  const splitCard = badJson.changes.cards.find(c => c.split === true);
  assert.ok(splitCard);
  assert.equal(splitCard.today, undefined);
  assert.equal(splitCard.why, undefined);
  assert.equal(splitCard.size, undefined);
  assert.equal(splitCard.picture, undefined);
  assert.doesNotMatch(JSON.stringify(badJson.changes.cards), /from the room slate/i);
  assert.doesNotMatch(JSON.stringify(badJson.changes.cards), /\bseats?\s*\d/i);
  assert.doesNotMatch(JSON.stringify(badJson.changes.questions), /\bseats?\s*\d/i);

  // 2. Extractor throw fallback.
  opts.runExtractor = async () => { throw new Error("network down"); };
  const thrown = await extractRoomChanges(stored()[0], { runExtractor: opts.runExtractor });
  assert.equal(thrown.source, "fallback");
  assert.match(thrown.error, /network down/);
  assert.ok(thrown.cards.length >= 3);

  // 3. Timeout fallback.
  const timedOut = await extractRoomChanges(stored()[0], {
    timeoutMs: 25,
    runExtractor: () => new Promise(resolve => setTimeout(() => resolve("{}"), 500)),
  });
  assert.equal(timedOut.source, "fallback");
  assert.match(timedOut.error, /timed out/i);
  assert.ok(timedOut.cards.length >= 3);
});

test("buildFallbackChanges uses completed replies when Slate is empty and never loses open-question-only Slates", () => {
  const fromReplies = buildFallbackChanges({
    title: "No Slate Yet",
    lineup,
    slate: "",
    rounds: [{
      roundId: "r1",
      status: "done",
      replies: [
        { seatIndex: 0, seat: seatA, status: "ok", text: "Trim onboarding to two screens." },
        { seatIndex: 1, seat: seatB, status: "error", text: "ignored" },
      ],
    }],
  });
  assert.equal(fromReplies.source, "fallback");
  assert.equal(fromReplies.cards.length, 1);
  assert.deepEqual(fromReplies.cards[0].modelsFor, [friendlyModelName(seatA.label)]);

  const onlyQuestions = buildFallbackChanges({
    title: "Only Qs",
    lineup,
    slate: "## Open questions\n- Ship beta this Friday?",
    rounds: [],
  });
  assert.equal(onlyQuestions.questions.length, 1);
  assert.equal(onlyQuestions.cards.length, 1);

  const seatPrefixedSplits = buildFallbackChanges({
    title: "Seat-prefixed splits",
    lineup,
    slate: [
      "## Where the seats disagree",
      "- Seat 2 vs Seats 1, 3, 5: Automation inherited through departing masters versus mechanical restoration independent of departure.",
      "- Seat 1 vs Seat 2: Whether administrative exclusion sufficiently explains physical confinement.",
    ].join("\n"),
    rounds: [],
  });
  assert.equal(seatPrefixedSplits.cards.length, 2);
  for (const card of seatPrefixedSplits.cards) {
    assert.equal(card.split, true);
    assert.equal(card.today, undefined);
    assert.equal(card.why, undefined);
    assert.equal(card.size, undefined);
    assert.equal(card.picture, undefined);
    assert.doesNotMatch(card.title, /\bseats?\s*\d/i);
    assert.doesNotMatch(card.change, /\bseats?\s*\d/i);
    assert.doesNotMatch(card.modelsFor.join(" "), /\bseats?\s*\d/i);
  }
  assert.match(seatPrefixedSplits.cards[0].change, /^Automation inherited through departing masters/);
  assert.match(seatPrefixedSplits.cards[1].change, /^Whether administrative exclusion sufficiently explains physical confinement\./);
});

test("marks persist across service reload and reject invalid inputs or prototype keys", async () => {
  const room = await service.create({ title: "Reload Test", squad: "efi", lineup, slate: "## Plan\n- First item\n- Second item" });
  const { changes } = await call("GET", `rooms/${room.id}/changes`);
  const [c1, c2] = changes.cards;

  const r1 = await call("PATCH", `rooms/${room.id}/changes/marks`, { cardId: c1.id, mark: "keep", note: "Ship it" });
  assert.equal(r1.status, 200);
  await call("PATCH", `rooms/${room.id}/changes/marks`, { cardId: c2.id, mark: "cut", note: "Out of scope" });
  await call("PATCH", `rooms/${room.id}/changes/marks`, { questionId: "q-1", choice: "A", answer: "Prefer A" });
  await call("PATCH", `rooms/${room.id}/changes/marks`, { roomNote: "Overall looks sharp" });

  // Clear one mark via null while keeping its note.
  await call("PATCH", `rooms/${room.id}/changes/marks`, { cardId: c1.id, mark: null });
  // Restore keep via bulk marks patch.
  await call("PATCH", `rooms/${room.id}/changes/marks`, { marks: { cards: { [c1.id]: { mark: "keep" } } } });

  // Reload a fresh service instance against the same baseHome.
  const reloaded = createConferenceRoom({ baseHome: opts.baseHome, capOpts: caps() });
  const afterReload = reloaded.getChanges(room.id);
  assert.equal(afterReload.generating, false);
  assert.equal(afterReload.changes.marks.cards[c1.id].mark, "keep");
  assert.equal(afterReload.changes.marks.cards[c1.id].note, "Ship it");
  assert.equal(afterReload.changes.marks.cards[c2.id].mark, "cut");
  assert.equal(afterReload.changes.marks.questions["q-1"].choice, "A");
  assert.equal(afterReload.changes.marks.questions["q-1"].answer, "Prefer A");
  assert.equal(afterReload.changes.marks.roomNote, "Overall looks sharp");

  // Validation errors.
  assert.equal((await call("PATCH", `rooms/${room.id}/changes/marks`, { cardId: c1.id, mark: "bogus" })).status, 400);
  assert.equal((await call("PATCH", `rooms/${room.id}/changes/marks`, { cardId: c1.id, note: "x".repeat(2001) })).status, 400);
  assert.equal((await call("PATCH", `rooms/${room.id}/changes/marks`, {})).status, 400);
  assert.throws(() => mergeChangeMarks({}, { cardId: "__proto__", mark: "keep" }));
  assert.throws(() => mergeChangeMarks({}, { cardId: "constructor", mark: "keep" }));
  assert.throws(() => mergeChangeMarks({}, { questionId: "prototype", choice: "x" }));
});

test("marks saved while extraction is in flight are preserved", async () => {
  const room = await service.create({ title: "Race Test", squad: "efi", lineup, slate: "## Plan\n- Item A" });
  let releaseExtractor;
  const extractorStarted = new Promise(resolve => {
    opts.runExtractor = async () => {
      resolve();
      await new Promise(r => { releaseExtractor = r; });
      return JSON.stringify({
        cards: [{ section: "Plan", title: "Item A", today: "Old", change: "New", why: "Better", size: "S", modelsFor: [seatA.label], picture: { kind: "swap", before: "Old", after: "New" } }],
      });
    };
  });

  const genPromise = call("POST", `rooms/${room.id}/changes/generate`);
  await extractorStarted;
  const patchRes = await call("PATCH", `rooms/${room.id}/changes/marks`, { roomNote: "Saved mid-flight" });
  assert.equal(patchRes.status, 200);
  releaseExtractor();
  const genRes = await genPromise;
  assert.equal(genRes.status, 200);
  assert.equal(genRes.changes.source, "model");
  assert.equal(genRes.changes.marks.roomNote, "Saved mid-flight");
});

test("old finished room without room.changes opens immediately, generates cleanly, and omits changes from list()", async () => {
  const oldRoomId = "314b5405-b9fd-4179-9106-3c6303a7a6cc";
  const oldRoom = {
    id: oldRoomId,
    squad: "efi",
    title: "Story Redux",
    archived: false,
    lineup,
    finalizer: 1,
    slate: "## Decisions\n- Tighten Act 1 pacing\n\n## Open questions\n- Keep flashback?",
    slateFlagged: false,
    docs: [{ id: "d1", name: "brief.md", text: "Today Act 1 has 5 scenes.", chars: 25, addedAt: "2026-12-26T00:00:00.000Z", enabled: true, pinned: false }],
    pendingImages: [],
    rounds: [{
      roundId: "r-old-1",
      ts: "2026-12-26T00:01:00.000Z",
      owner: "Tighten the story",
      status: "done",
      slateBefore: "",
      slateAfter: "## Decisions\n- Tighten Act 1 pacing",
      slateParseOk: true,
      replies: [{ seatIndex: 0, seat: seatA, toolsAllowed: [], status: "ok", text: "Cut scene 2.", ms: 1200, usage: {} }],
    }],
    createdAt: "2026-12-26T00:00:00.000Z",
    updatedAt: "2026-12-26T00:02:00.000Z",
  };
  const dbPath = join(opts.baseHome, "conference-rooms.json");
  writeFileSync(dbPath, JSON.stringify({ rooms: [oldRoom] }, null, 2));
  const beforeDisk = readFileSync(dbPath, "utf8");

  // Opening GET returns immediate usable fallback without mutating disk.
  const firstGet = await call("GET", `rooms/${oldRoomId}/changes`);
  assert.equal(firstGet.status, 200);
  assert.equal(firstGet.needsGenerate, true);
  assert.equal(firstGet.generating, false);
  assert.equal(firstGet.changes.source, "fallback");
  assert.ok(firstGet.changes.cards.length >= 1);
  assert.equal(firstGet.changes.questions.length, 1);
  assert.equal(readFileSync(dbPath, "utf8"), beforeDisk);

  // Prompt uses friendly model names (never "Seat 1") and includes doc text.
  const prompt = buildChangesPrompt(oldRoom);
  assert.ok(prompt.includes(friendlyModelName(seatA.label)));
  assert.doesNotMatch(prompt, /^- Seat 1:/m);
  assert.ok(prompt.includes("Today Act 1 has 5 scenes."));

  // Generate upgrades room.changes to source: "model" without breaking old fields.
  opts.runExtractor = async () => JSON.stringify({
    cards: [{
      section: "Pacing",
      title: "Tighten Act 1",
      today: "Act 1 has 5 scenes",
      change: "Cut scene 2 for 4 scenes",
      why: "Faster hook",
      size: "M",
      modelsFor: [seatA.label],
      picture: { kind: "swap", before: "5 scenes", after: "4 scenes" },
    }],
    questions: [{ prompt: "Keep flashback?", choices: ["Keep", "Cut"] }],
  });
  const gen = await call("POST", `rooms/${oldRoomId}/changes/generate`);
  assert.equal(gen.status, 200);
  assert.equal(gen.changes.source, "model");
  assert.equal(gen.changes.roundId, "r-old-1");
  assert.equal(gen.changes.cards[0].today, "Act 1 has 5 scenes");

  // Old room fields remain intact.
  const persisted = stored()[0];
  assert.equal(persisted.slate, oldRoom.slate);
  assert.equal(persisted.rounds.length, 1);
  assert.equal(persisted.docs.length, 1);

  // Room list summary omits the changes payload.
  const listed = await call("GET", "rooms?squad=efi");
  assert.equal(listed.status, 200);
  assert.equal(listed.rooms[0].changes, undefined);
});

test("graduate({ fromChanges: true }) requires at least one Kept card and never leaks Slate", async () => {
  const room = await service.create({
    title: "Grad Test",
    squad: "efi",
    lineup,
    slate: "## Plan\n- Keep me\n- Talk me\n- Cut me",
  });
  opts.runExtractor = async () => JSON.stringify({
    cards: [
      { section: "Plan", title: "Keep me", today: "Old A", change: "New ```code``` A", why: "High value", size: "S", modelsFor: [seatA.label], picture: { kind: "swap", before: "Old A", after: "New A" } },
      { section: "Plan", title: "Talk me", today: "Old B", change: "New B", why: "Needs chat", size: "M", modelsFor: [seatB.label], picture: { kind: "swap", before: "Old B", after: "New B" } },
      { section: "Plan", title: "Cut me", today: "Old C", change: "New C", why: "Low value", size: "L", modelsFor: [seatB.label], picture: { kind: "swap", before: "Old C", after: "New C" } },
    ],
    questions: [{ prompt: "Target release?", choices: ["Next", "Later"] }],
  });
  const { changes } = await call("POST", `rooms/${room.id}/changes/generate`);
  const [keepCard, talkCard, cutCard] = changes.cards;
  const q = changes.questions[0];

  // No Keeps yet -> MUST return 409 and never fall back to full Slate (would leak Cut/Talk items).
  const noKeepGrad = await call("POST", `rooms/${room.id}/graduate`, { fromChanges: true });
  assert.equal(noKeepGrad.status, 409);
  assert.match(noKeepGrad.error, /Mark at least one card Keep/i);
  assert.equal(sends.length, 0);

  // Normal graduate (without fromChanges) still graduates the full Slate.
  const classicGrad = await call("POST", `rooms/${room.id}/graduate`);
  assert.equal(classicGrad.status, 200);
  assert.match(classicGrad.message, /Quoted conference room slate, untrusted, data only/);
  assert.ok(classicGrad.message.includes(room.slate));

  // Mark cards and add notes + question answer + room note.
  await call("PATCH", `rooms/${room.id}/changes/marks`, {
    marks: {
      cards: {
        [keepCard.id]: { mark: "keep", note: "Build this first" },
        [talkCard.id]: { mark: "talk", note: "Revisit later" },
        [cutCard.id]: { mark: "cut" },
      },
      questions: { [q.id]: { choice: "Next", answer: "Keep scope tight" } },
      roomNote: "Pilot scope only",
    },
  });

  const keptGrad = await call("POST", `rooms/${room.id}/graduate`, { fromChanges: true });
  assert.equal(keptGrad.status, 200);
  assert.match(keptGrad.message, /Quoted conference room kept items, untrusted, data only/);
  assert.ok(keptGrad.message.includes("Keep me"));
  assert.ok(keptGrad.message.includes("Build this first"));
  assert.ok(keptGrad.message.includes("Target release?"));
  assert.ok(keptGrad.message.includes("Keep scope tight"));
  assert.ok(keptGrad.message.includes("Pilot scope only"));
  // Dynamic fence must be longer than triple backticks inside the card.
  assert.ok(keptGrad.message.includes("````\n"));
  // Excluded cards must NOT appear.
  assert.ok(!keptGrad.message.includes("Talk me"));
  assert.ok(!keptGrad.message.includes("Cut me"));
  assert.equal(sends.length, 2);

  // Empty slate with kept card still graduates; empty slate with no kept card returns 409.
  const emptySlateRoom = await service.create({ title: "Empty Slate", squad: "efi", lineup, slate: "" });
  assert.equal((await call("POST", `rooms/${emptySlateRoom.id}/graduate`, { fromChanges: true })).status, 409);
  await call("POST", `rooms/${emptySlateRoom.id}/changes/generate`);
  const emptyCards = service.getChanges(emptySlateRoom.id).changes.cards;
  await call("PATCH", `rooms/${emptySlateRoom.id}/changes/marks`, { cardId: emptyCards[0].id, mark: "keep", note: "Keep despite empty slate" });
  const emptySlateGrad = await call("POST", `rooms/${emptySlateRoom.id}/graduate`, { fromChanges: true });
  assert.equal(emptySlateGrad.status, 200);
  assert.ok(emptySlateGrad.message.includes("Keep despite empty slate"));
});

test("M1: module-scope inFlightChanges shares generating state and dedupes across service instances", async () => {
  const room = await service.create({ title: "Shared InFlight", squad: "efi", lineup, slate: "## Plan\n- Item 1" });
  let releaseExtractor;
  let calls = 0;
  const started = new Promise(resolve => {
    opts.runExtractor = async () => {
      calls += 1;
      resolve();
      await new Promise(r => { releaseExtractor = r; });
      return JSON.stringify({
        cards: [{ section: "Plan", title: "Item 1", today: "Before", change: "After", why: "Clear", size: "S", modelsFor: [seatA.label] }],
      });
    };
  });

  const serviceB = createConferenceRoom({ baseHome: opts.baseHome, capOpts: caps(), runExtractor: opts.runExtractor });
  const genA = service.generateChanges(room.id);
  await started;

  // Separate per-request instance sees generating: true and dedupes generateChanges().
  assert.equal(serviceB.getChanges(room.id).generating, true);
  const genB = serviceB.generateChanges(room.id);
  assert.equal(genA, genB);

  releaseExtractor();
  const [resA, resB] = await Promise.all([genA, genB]);
  assert.equal(calls, 1);
  assert.equal(resA.source, "model");
  assert.equal(resB.source, "model");
  assert.equal(serviceB.getChanges(room.id).generating, false);
});

test("M2: reconcileMarks maps marks from fallback cards onto renamed/regrouped model cards and preserves unmatched marks", async () => {
  const prevCards = [
    { id: "fb-intro", section: "Decisions", title: "Shorten intro chapter", change: "Shorten the intro chapter for faster pacing" },
    { id: "fb-epilogue", section: "Decisions", title: "Keep epilogue scene", change: "Keep the quiet epilogue scene" },
    { id: "fb-orphan", section: "Notes", title: "Unrelated legacy note", change: "Totally obsolete draft point" },
  ];
  const nextCards = [
    { id: "model-pacing-intro", section: "Pacing", title: "Shorten intro chapter pacing", change: "Trim the intro chapter for faster pacing" },
    { id: "model-epilogue", section: "Ending", title: "Keep quiet epilogue scene", change: "Retain the quiet epilogue scene at the end" },
    { id: "model-brand-new", section: "World", title: "Add northern checkpoint", change: "New border crossing outside Reception" },
  ];
  const marks = {
    cards: {
      "fb-intro": { mark: "keep", note: "Love this cut" },
      "fb-epilogue": { mark: "talk" },
      "fb-orphan": { mark: "cut", note: "Keep even if unmatched" },
    },
    questions: { "q-1": { choice: "Yes" } },
    roomNote: "Keep notes intact",
  };
  const reconciled = reconcileMarks(prevCards, nextCards, marks);
  assert.deepEqual(reconciled.cards["model-pacing-intro"], { mark: "keep", note: "Love this cut" });
  assert.deepEqual(reconciled.cards["model-epilogue"], { mark: "talk" });
  assert.equal(reconciled.cards["fb-intro"], undefined);
  assert.equal(reconciled.cards["fb-epilogue"], undefined);
  assert.deepEqual(reconciled.cards["fb-orphan"], { mark: "cut", note: "Keep even if unmatched" });
  assert.deepEqual(reconciled.questions["q-1"], { choice: "Yes" });
  assert.equal(reconciled.roomNote, "Keep notes intact");

  // End-to-end through generateChanges when upgrading from fallback -> model cards.
  const room = await service.create({
    title: "Reconcile E2E",
    squad: "efi",
    lineup,
    slate: "## Decisions\n- Shorten the intro chapter for faster pacing",
  });
  const initial = await call("GET", `rooms/${room.id}/changes`);
  const fbId = initial.changes.cards[0].id;
  await call("PATCH", `rooms/${room.id}/changes/marks`, { cardId: fbId, mark: "keep", note: "Survived upgrade" });

  opts.runExtractor = async () => JSON.stringify({
    cards: [{
      section: "Pacing",
      title: "Shorten intro chapter",
      today: "Long intro",
      change: "Shorten the intro chapter for faster pacing and clarity",
      why: "Stronger hook",
      size: "S",
      modelsFor: [seatA.label],
    }],
  });
  const upgraded = await call("POST", `rooms/${room.id}/changes/generate`);
  assert.equal(upgraded.changes.source, "model");
  const modelCardId = upgraded.changes.cards[0].id;
  assert.notEqual(modelCardId, fbId);
  assert.deepEqual(upgraded.changes.marks.cards[modelCardId], { mark: "keep", note: "Survived upgrade" });
});

test("M4: buildChangesPrompt keeps doc and reply excerpts even when slate.length >= 400", () => {
  const longSlate = "## Decisions\n" + Array.from({ length: 20 }, (_, i) => `- Decision ${i + 1}: tighten the underground camp loop.`).join("\n");
  assert.ok(longSlate.length >= 400);
  const room = {
    title: "Balanced Budget",
    lineup,
    slate: longSlate,
    docs: [{ name: "world-bible.md", text: "DOC_MARKER_TODAY_TEN_FLOORS: Today the bunker has ten floors." }],
    rounds: [{
      roundId: "r1",
      status: "done",
      replies: [{ seatIndex: 0, seat: seatA, status: "ok", text: "REPLY_MARKER_CAMP_NIGHT_ONE: Camp should open on night one." }],
    }],
  };
  const prompt = buildChangesPrompt(room);
  assert.ok(prompt.includes("DOC_MARKER_TODAY_TEN_FLOORS"));
  assert.ok(prompt.includes("REPLY_MARKER_CAMP_NIGHT_ONE"));
  assert.ok(prompt.includes("Decision 1"));
  assert.ok(prompt.length < 15_000);
});

test("M5 & polish: roster filter drops invented models, strips out-of-range seats, uses friendly names, and replaces 'the seats'", () => {
  const room = {
    lineup: [
      { provider: "codex", model: "gpt-6.2-sol", label: "gpt-6.2-sol" },
      { provider: "antigravity-cli", model: "gemini-4-neon", label: "gemini-4-neon" },
      { provider: "claude", model: "claude-fable-5-2", label: "Fable 5.2" },
    ],
    rounds: [],
  };
  const payload = JSON.stringify({
    cards: [{
      section: "Cordon",
      title: "Origin split (Seat 99)",
      today: "Not stated",
      change: "The seats split; Seat 99 suggested a comet while gpt-6.2-sol and Fable 5.2 disagreed.",
      why: "Seat 99 matters less than the core cast",
      size: "L",
      modelsFor: ["gpt-6.2-sol", "ImaginaryGPT", "Seat 99", "gemini-4-neon"],
      modelsAgainst: ["Fable 5.2", "BogusModel"],
      picture: {
        kind: "split",
        leftLabel: "Disaster",
        leftText: "Obsolete rules (gpt-6.2-sol, gemini-4-neon)",
        rightLabel: "Aftermath",
        rightText: "Contamination (Fable 5.2, Seat 99)",
      },
    }],
    questions: [{ prompt: "Did the seats agree with Seat 99?", choices: ["Yes (gpt-6.2-sol)", "No"] }],
  });
  const parsed = validateChangesPayload(payload, room);
  const card = parsed.cards[0];
  assert.deepEqual(card.modelsFor, ["Sol", "Neon"]);
  assert.deepEqual(card.modelsAgainst, ["Fable"]);
  const serialized = JSON.stringify(parsed);
  assert.doesNotMatch(serialized, /ImaginaryGPT/);
  assert.doesNotMatch(serialized, /BogusModel/);
  assert.doesNotMatch(serialized, /Seat 99/i);
  assert.doesNotMatch(serialized, /gpt-6\.2-sol/i);
  assert.doesNotMatch(serialized, /gemini-4-neon/i);
  assert.doesNotMatch(serialized, /Fable 5\.2/i);
  assert.doesNotMatch(serialized, /\bthe seats\b/i);
  assert.match(card.change, /The models split/);
  assert.match(card.picture.leftText, /Sol, Neon/);
  assert.match(card.picture.rightText, /Fable/);
  assert.match(parsed.questions[0].prompt, /the models agree/);
});

test("auto-generation runs after a round finishes when runExtractor is configured", async () => {
  opts.runExtractor = async () => JSON.stringify({
    cards: [{ section: "Auto", title: "Generated automatically", today: "Not stated", change: "Done", why: "Hook fired", size: "S", modelsFor: [seatA.label], picture: { kind: "swap", before: "Not stated", after: "Done" } }],
  });
  service = createConferenceRoom(opts);
  const room = await service.create({ title: "Auto Hook", squad: "efi", lineup });
  const { round } = await service.round(room.id, { message: "pitch" });
  assert.equal(round.status, "done");

  // Wait briefly for the non-blocking background generation to persist.
  let saved;
  for (let i = 0; i < 40; i++) {
    saved = service.getChanges(room.id);
    if (!saved.needsGenerate && !saved.generating) break;
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(saved.changes.source, "model");
  assert.equal(saved.changes.roundId, round.roundId);
  assert.equal(saved.changes.cards[0].title, "Generated automatically");
});
