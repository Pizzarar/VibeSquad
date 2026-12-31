import "./setup/hermetic.mjs";
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto, { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { tryCreateLock } from "../runner/lock.mjs";
import { guestSeats, runGuestSeat } from "../server/council-ask.mjs";
import { runGuestAcp } from "../server/guest-acp.mjs";
import { CONFERENCE_ROOMS_KEEP, createConferenceRoom } from "../server/conference-room.mjs";
import {
  buildChangesPacket,
  buildChangesPacketWithBaseline,
  buildChangesPrompt,
  buildFallbackChanges,
  buildPriorV2PacketVariants,
  buildTodayBaselineCorpus,
  cardProposalFingerprint,
  effectiveRoomImagesKey,
  effectiveRoomTitle,
  effectiveSeatLegendKey,
  extractRoomChanges,
  friendlyModelName,
  hasStructuredSourceContent,
  isContributingReply,
  latestCompletedRound,
  makeCardId,
  MAX_EXTRACTOR_PACKET_CHARS,
  MAX_FIELD_LEN,
  mergeChangeMarks,
  pickExtractorSeat,
  replaceModelIds,
  replaceSeatRefs,
  stripSeatAttribution,
  validateChangesPayload,
} from "../server/conference-changes.mjs";
import { INLINE_MODEL_RULES, matchFriendlyModelName } from "../server/conference-model-names.mjs";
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
const revOf = changes => `${changes?.generatedAt ?? ""}|${changes?.source ?? ""}|${(changes?.cards ?? []).map(c => c?.id ?? "").join(",")}`;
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
    slate: "## Existing material\n- Fixed sidebar today.\n- One step flow today.\n- Manual setup today.",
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
          todayQuote: "Fixed sidebar today.",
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
          todayQuote: "One step flow today.",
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

  // Bogus imageId falls back safely to swap with verified quote verbatim as before.
  assert.deepEqual(result.cards[1].picture, { kind: "swap", before: "Fixed sidebar today.", after: "Drawer" });
  assert.equal(result.cards[1].split, true);
  assert.deepEqual(result.cards[1].modelsAgainst, [friendlyModelName(seatB.label)]);

  // Invalid picture kind falls back safely to swap with verified quote verbatim as before.
  assert.deepEqual(result.cards[2].picture, { kind: "swap", before: "One step flow today.", after: "Three steps" });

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

test("bad JSON, extractor error, and timeout fall back cleanly to final plain cards where marking works", async () => {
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

  // Before generation finishes, plain preview cards are read-only (409 on mark writes).
  const initial = await call("GET", `rooms/${room.id}/changes`);
  assert.equal(initial.needsGenerate, true);
  assert.equal(initial.changes.source, "fallback");
  assert.equal(initial.changes.final, false);
  assert.ok(initial.changes.cards.length >= 3);
  const firstCardId = initial.changes.cards[0].id;
  const firstQId = initial.changes.questions[0].id;
  const earlyMark = await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardId: firstCardId,
    mark: "keep",
    note: "Too early",
  });
  assert.equal(earlyMark.status, 409);

  // 1. Bad JSON fallback -> final plain cards, marking now opens!
  opts.runExtractor = async () => "totally not json {{{";
  const badJson = await call("POST", `rooms/${room.id}/changes/generate`);
  assert.equal(badJson.status, 200);
  assert.equal(badJson.changes.source, "fallback");
  assert.equal(badJson.changes.final, true);
  assert.ok(badJson.changes.error);
  assert.ok(badJson.changes.cards.length >= 3);
  const savedCardMark = await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardId: badJson.changes.cards[0].id,
    fingerprint: badJson.changes.cards[0].fingerprint,
    cardsRevision: revOf(badJson.changes),
    mark: "keep",
    note: "Definitely keep this",
  });
  assert.equal(savedCardMark.status, 200);
  assert.equal(savedCardMark.marks.cards[badJson.changes.cards[0].id].mark, "keep");
  assert.equal(savedCardMark.marks.cards[badJson.changes.cards[0].id].fingerprint, badJson.changes.cards[0].fingerprint);
  assert.equal(savedCardMark.marks.cards[badJson.changes.cards[0].id].snapshot.title, badJson.changes.cards[0].title);
  assert.equal(savedCardMark.marks.cards[badJson.changes.cards[0].id].snapshot.change, badJson.changes.cards[0].change);
  assert.equal(savedCardMark.marks.cards[badJson.changes.cards[0].id].snapshot.section, badJson.changes.cards[0].section);

  const invalidFallbackChoice = await call("PATCH", `rooms/${room.id}/changes/marks`, {
    questionId: firstQId,
    cardsRevision: revOf(badJson.changes),
    choice: "Yes",
    answer: "Keep it brief",
  });
  assert.equal(invalidFallbackChoice.status, 400);

  const savedQMark = await call("PATCH", `rooms/${room.id}/changes/marks`, {
    questionId: firstQId,
    cardsRevision: revOf(badJson.changes),
    answer: "Keep it brief",
  });
  assert.equal(savedQMark.status, 200);
  assert.equal(savedQMark.marks.questions[firstQId].answer, "Keep it brief");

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
  opts.runExtractor = async () => JSON.stringify({
    cards: [
      { section: "Plan", title: "First item", change: "First item", modelsFor: [seatA.label] },
      { section: "Plan", title: "Second item", change: "Second item", modelsFor: [seatB.label] },
    ],
    questions: [{ prompt: "Which approach?", choices: ["A", "B"] }],
  });
  const { changes } = await call("POST", `rooms/${room.id}/changes/generate`);
  assert.equal(changes.final, true);
  const [c1, c2] = changes.cards;
  const q1 = changes.questions[0];

  const rev = revOf(changes);
  const r1 = await call("PATCH", `rooms/${room.id}/changes/marks`, { cardId: c1.id, fingerprint: c1.fingerprint, cardsRevision: rev, mark: "keep", note: "Ship it" });
  assert.equal(r1.status, 200);
  await call("PATCH", `rooms/${room.id}/changes/marks`, { cardId: c2.id, fingerprint: c2.fingerprint, cardsRevision: rev, mark: "cut", note: "Out of scope" });
  await call("PATCH", `rooms/${room.id}/changes/marks`, { questionId: q1.id, cardsRevision: rev, choice: "A", answer: "Prefer A" });
  await call("PATCH", `rooms/${room.id}/changes/marks`, { cardsRevision: rev, roomNote: "Overall looks sharp" });

  // Clear one mark via null while keeping its note.
  await call("PATCH", `rooms/${room.id}/changes/marks`, { cardId: c1.id, fingerprint: c1.fingerprint, cardsRevision: rev, mark: null });
  // Restore keep via bulk marks patch.
  await call("PATCH", `rooms/${room.id}/changes/marks`, { cardsRevision: rev, marks: { cards: { [c1.id]: { mark: "keep", fingerprint: c1.fingerprint } } } });

  // Reload a fresh service instance against the same baseHome.
  const reloaded = createConferenceRoom({ baseHome: opts.baseHome, capOpts: caps() });
  const afterReload = reloaded.getChanges(room.id);
  assert.equal(afterReload.generating, false);
  assert.equal(afterReload.changes.final, true);
  assert.equal(afterReload.changes.marks.cards[c1.id].mark, "keep");
  assert.equal(afterReload.changes.marks.cards[c1.id].note, "Ship it");
  assert.equal(afterReload.changes.marks.cards[c1.id].fingerprint, c1.fingerprint);
  assert.equal(afterReload.changes.marks.cards[c1.id].snapshot.title, c1.title);
  assert.equal(afterReload.changes.marks.cards[c2.id].mark, "cut");
  assert.equal(afterReload.changes.marks.questions[q1.id].choice, "A");
  assert.equal(afterReload.changes.marks.questions[q1.id].answer, "Prefer A");
  assert.equal(afterReload.changes.marks.roomNote, "Overall looks sharp");

  // Validation errors.
  assert.equal((await call("PATCH", `rooms/${room.id}/changes/marks`, { cardId: c1.id, fingerprint: c1.fingerprint, cardsRevision: rev, mark: "bogus" })).status, 400);
  assert.equal((await call("PATCH", `rooms/${room.id}/changes/marks`, { cardId: c1.id, fingerprint: c1.fingerprint, cardsRevision: rev, note: "x".repeat(2001) })).status, 400);
  assert.equal((await call("PATCH", `rooms/${room.id}/changes/marks`, { cardsRevision: rev })).status, 400);
  assert.throws(() => mergeChangeMarks({}, { cardId: "__proto__", mark: "keep" }));
  assert.throws(() => mergeChangeMarks({}, { cardId: "constructor", mark: "keep" }));
  assert.throws(() => mergeChangeMarks({}, { questionId: "prototype", choice: "x" }));
});

test("mark writes are rejected with 409 while extraction is in flight", async () => {
  const room = await service.create({ title: "ReadOnly Flight Test", squad: "efi", lineup, slate: "## Plan\n- Item A" });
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
  const inFlightState = await call("GET", `rooms/${room.id}/changes`);
  assert.equal(inFlightState.generating, true);
  assert.equal(inFlightState.changes.final, false);

  const patchRes = await call("PATCH", `rooms/${room.id}/changes/marks`, { roomNote: "Saved mid-flight" });
  assert.equal(patchRes.status, 409);

  releaseExtractor();
  const genRes = await genPromise;
  assert.equal(genRes.status, 200);
  assert.equal(genRes.changes.source, "model");
  assert.equal(genRes.changes.final, true);
  assert.equal(genRes.changes.marks.roomNote, undefined);

  // Once final, marking succeeds.
  const okPatch = await call("PATCH", `rooms/${room.id}/changes/marks`, { cardsRevision: revOf(genRes.changes), roomNote: "Saved after final" });
  assert.equal(okPatch.status, 200);
  assert.equal(okPatch.marks.roomNote, "Saved after final");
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
      todayQuote: "Today Act 1 has 5 scenes.",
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
  assert.equal(gen.changes.cards[0].today, "Today Act 1 has 5 scenes.");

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

test("classic graduate still graduates full Slate and bulk PATCH /changes/marks persists cleanly", async () => {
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

  // Classic graduate always graduates the full Slate (even with no Keeps marked).
  const classicGrad = await call("POST", `rooms/${room.id}/graduate`);
  assert.equal(classicGrad.status, 200);
  assert.match(classicGrad.message, /Quoted conference room slate, untrusted, data only/);
  assert.ok(classicGrad.message.includes(room.slate));
  assert.equal(sends.length, 1);

  // Bulk mark PATCH persists card marks + notes + question answer + room note.
  const rev = revOf(changes);
  const bulkMarkRes = await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardsRevision: rev,
    marks: {
      cards: {
        [keepCard.id]: { mark: "keep", note: "Build this first", fingerprint: keepCard.fingerprint },
        [talkCard.id]: { mark: "talk", note: "Revisit later", fingerprint: talkCard.fingerprint },
        [cutCard.id]: { mark: "cut", fingerprint: cutCard.fingerprint },
      },
      questions: { [q.id]: { choice: "Next", answer: "Keep scope tight" } },
      roomNote: "Pilot scope only",
    },
  });
  assert.equal(bulkMarkRes.status, 200);
  assert.equal(bulkMarkRes.marks.cards[keepCard.id].mark, "keep");
  assert.equal(bulkMarkRes.marks.cards[keepCard.id].note, "Build this first");
  assert.equal(bulkMarkRes.marks.questions[q.id].choice, "Next");
  assert.equal(bulkMarkRes.marks.roomNote, "Pilot scope only");

  // Even when a changes body field like fromChanges is sent, POST /graduate ignores it and stays classic Slate graduation.
  const classicAgain = await call("POST", `rooms/${room.id}/graduate`, { fromChanges: true });
  assert.equal(classicAgain.status, 200);
  assert.match(classicAgain.message, /Quoted conference room slate, untrusted, data only/);
  assert.ok(classicAgain.message.includes(room.slate));
  assert.equal(sends.length, 2);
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

test("H1: marks bind to exact cardId + fingerprint + snapshot; PATCH rejects mismatched hashes with 409", async () => {
  const room = await service.create({
    title: "Fingerprint Guard",
    squad: "efi",
    lineup,
    slate: "## UI\n- Keep the shared toolbar visible on mobile and desktop",
  });
  opts.runExtractor = async () => JSON.stringify({
    cards: [{
      section: "UI",
      title: "Shared toolbar",
      today: "Not stated",
      change: "Keep the shared toolbar visible on mobile and desktop",
      why: "Consistent navigation",
      size: "S",
      modelsFor: [seatA.label],
    }],
  });
  const gen1 = await call("POST", `rooms/${room.id}/changes/generate`);
  const card = gen1.changes.cards[0];
  assert.ok(card.fingerprint, "card must expose deterministic fingerprint");
  assert.equal(card.fingerprint, cardProposalFingerprint(card));

  // Changing any bound field (section, title, today, change) changes the fingerprint.
  assert.notEqual(cardProposalFingerprint({ ...card, section: "Header" }), card.fingerprint);
  assert.notEqual(cardProposalFingerprint({ ...card, title: "Other toolbar" }), card.fingerprint);
  assert.notEqual(cardProposalFingerprint({ ...card, today: "Hidden toolbar" }), card.fingerprint);
  assert.notEqual(cardProposalFingerprint({ ...card, change: "Remove the shared toolbar" }), card.fingerprint);

  // Stale fingerprint on PATCH /changes/marks returns 409.
  const rev1 = revOf(gen1.changes);
  const staleMark = await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardId: card.id,
    fingerprint: "deadbeef00000000",
    cardsRevision: rev1,
    mark: "keep",
  });
  assert.equal(staleMark.status, 409);

  // M1: omitted/empty cardsRevision or fingerprint on PATCH /changes/marks returns 409.
  assert.equal((await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardId: card.id,
    fingerprint: card.fingerprint,
    mark: "keep",
  })).status, 409);
  assert.equal((await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardId: card.id,
    fingerprint: card.fingerprint,
    cardsRevision: "   ",
    mark: "keep",
  })).status, 409);
  assert.equal((await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardId: card.id,
    cardsRevision: rev1,
    mark: "keep",
  })).status, 409);
  assert.equal((await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardsRevision: rev1,
    marks: { cards: { [card.id]: { mark: "keep" } } },
  })).status, 409);

  // Exact cardId + fingerprint + cardsRevision saves snapshot alongside the mark.
  const okMark = await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardId: card.id,
    fingerprint: card.fingerprint,
    cardsRevision: rev1,
    mark: "keep",
  });
  assert.equal(okMark.status, 200);
  assert.deepEqual(okMark.marks.cards[card.id].snapshot, {
    section: "UI",
    title: "Shared toolbar",
    today: "Not stated",
    change: "Keep the shared toolbar visible on mobile and desktop",
  });

  // Simulate proposal changing underneath the same card ID on disk -> stale fingerprint PATCH returns 409 with refreshed changes.
  const dbPath = join(opts.baseHome, "conference-rooms.json");
  const disk = JSON.parse(readFileSync(dbPath, "utf8"));
  disk.rooms[0].changes.cards[0].change = "Remove the shared toolbar on mobile and desktop";
  disk.rooms[0].changes.cards[0].fingerprint = cardProposalFingerprint(disk.rooms[0].changes.cards[0]);
  writeFileSync(dbPath, JSON.stringify(disk, null, 2));

  const stalePatchAfterEdit = await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardId: card.id,
    fingerprint: card.fingerprint,
    cardsRevision: rev1,
    mark: "talk",
  });
  assert.equal(stalePatchAfterEdit.status, 409);
  assert.ok(stalePatchAfterEdit.changes, "409 response should include refreshed changes");
  assert.equal(stalePatchAfterEdit.changes.cards[0].change, "Remove the shared toolbar on mobile and desktop");
});

test("M1 (round 2 race): completing round 2 while round 1 extraction is pending does not reuse or save round 1", async () => {
  const room = await service.create({ title: "Round Race", squad: "efi", lineup, slate: "## Round 1\n- First decision" });
  const dbPath = join(opts.baseHome, "conference-rooms.json");

  // Seed completed round 1.
  const seed = JSON.parse(readFileSync(dbPath, "utf8"));
  seed.rooms[0].rounds = [{
    roundId: "r-1",
    ts: "2026-12-26T10:00:00.000Z",
    completedAt: "2026-12-26T10:01:00.000Z",
    owner: "pitch 1",
    status: "done",
    replies: [{ seatIndex: 0, seat: seatA, status: "ok", text: "Round 1 reply" }],
  }];
  writeFileSync(dbPath, JSON.stringify(seed, null, 2));

  let releaseR1;
  let r1Started;
  const r1Ready = new Promise(resolve => { r1Started = resolve; });
  const seenCalls = [];
  opts.runExtractor = async ({ room: snap }) => {
    const rid = snap.rounds.at(-1)?.roundId;
    seenCalls.push(rid);
    if (rid === "r-1") {
      r1Started();
      await new Promise(resolve => { releaseR1 = resolve; });
      return JSON.stringify({
        cards: [{ section: "R1", title: "Stale round 1 card", change: "From round 1", modelsFor: [seatA.label] }],
      });
    }
    return JSON.stringify({
      cards: [{ section: "R2", title: "Fresh round 2 card", change: "From round 2", modelsFor: [seatA.label] }],
    });
  };
  service = createConferenceRoom(opts);

  const r1Promise = service.generateChanges(room.id);
  await r1Ready;

  // Complete round 2 while round 1 extraction is still pending.
  const disk = JSON.parse(readFileSync(dbPath, "utf8"));
  disk.rooms[0].slate = "## Round 2\n- Second decision";
  disk.rooms[0].rounds.push({
    roundId: "r-2",
    ts: "2026-12-26T10:05:00.000Z",
    completedAt: "2026-12-26T10:06:00.000Z",
    owner: "pitch 2",
    status: "done",
    replies: [{ seatIndex: 0, seat: seatA, status: "ok", text: "Round 2 reply" }],
  });
  writeFileSync(dbPath, JSON.stringify(disk, null, 2));

  // Starting generation for round 2 must NOT reuse round 1's job.
  assert.equal(service.getChanges(room.id).generating, false);
  assert.equal(service.getChanges(room.id).needsGenerate, true);
  const r2Promise = service.generateChanges(room.id);
  assert.notEqual(r1Promise, r2Promise);

  const r2Result = await r2Promise;
  assert.equal(r2Result.sourceRoundId, "r-2");
  assert.equal(r2Result.cards[0].title, "Fresh round 2 card");
  assert.equal(service.getChanges(room.id).needsGenerate, undefined);

  // Now let round 1 finish — it must be discarded and NOT overwrite round 2!
  releaseR1();
  const r1Discard = await r1Promise;
  assert.equal(r1Discard.final, true, "discarded stale job must not mark newer final set as final:false");
  assert.equal(r1Discard.sourceRoundId, "r-2");
  const finalState = service.getChanges(room.id);
  assert.equal(finalState.needsGenerate, undefined);
  assert.equal(finalState.changes.sourceRoundId, "r-2");
  assert.equal(finalState.changes.cards[0].title, "Fresh round 2 card");
  assert.deepEqual(seenCalls, ["r-1", "r-2"]);
});

test("M2 (stale IDs): PATCH /changes/marks rejects retired cardId and mismatched cardsRevision with 409", async () => {
  const room = await service.create({ title: "Stale Marks", squad: "efi", lineup, slate: "## Plan\n- Old card" });
  const initial = await call("GET", `rooms/${room.id}/changes`);
  const oldId = initial.changes.cards[0].id;

  opts.runExtractor = async () => JSON.stringify({
    cards: [{ section: "New", title: "Completely replaced card", change: "New proposal", modelsFor: [seatA.label] }],
  });
  const upgraded = await call("POST", `rooms/${room.id}/changes/generate`);
  const newId = upgraded.changes.cards[0].id;
  assert.notEqual(oldId, newId);

  const staleRes = await call("PATCH", `rooms/${room.id}/changes/marks`, { cardId: oldId, fingerprint: initial.changes.cards[0].fingerprint, cardsRevision: revOf(upgraded.changes), mark: "keep" });
  assert.equal(staleRes.status, 409);
  assert.ok(staleRes.changes);
  assert.equal(staleRes.changes.cards[0].id, newId);

  const badRevRes = await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardId: newId,
    mark: "keep",
    cardsRevision: "stale|fallback|old",
  });
  assert.equal(badRevRes.status, 409);
});

test("M4: Today requires verbatim todayQuote in packet, packet <= 12,000 chars, and baseline headings are prioritized intact", () => {
  // (i) Fabricated price or missing/unmatched todayQuote -> "Not stated"
  const bareRoom = { title: "Pricing", lineup, slate: "## Plan\n- Simplify onboarding flow", docs: [], rounds: [] };
  const fabricated = validateChangesPayload(JSON.stringify({
    cards: [{ section: "Pricing", title: "Lower fee", today: "Currently costs $49/month per seat", todayQuote: "costs $49/month", change: "Drop fee to free", modelsFor: [seatA.label] }],
  }), bareRoom);
  assert.equal(fabricated.cards[0].today, "Not stated");
  assert.equal(fabricated.cards[0].todayQuote, undefined);

  const noQuote = validateChangesPayload(JSON.stringify({
    cards: [{ section: "Plan", title: "Simplify onboarding", today: "Simplify onboarding flow", change: "Cut to two steps", modelsFor: [seatA.label] }],
  }), bareRoom);
  assert.equal(noQuote.cards[0].today, "Not stated");

  // Legitimate grounded Today with verbatim todayQuote copied from <packet> survives.
  const groundedRoom = {
    title: "Story",
    lineup,
    slate: "## Existing material\n- Eight existing squadmates and 17 hideout rooms.",
    docs: [{ name: "PLAN_HOME_BASE.md", text: "## For the last seat only: today's game\n- There is no hunter. No trader leads trapping, fishing or cooking." }],
    rounds: [],
  };
  const grounded = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Home",
        title: "Add Hunter",
        today: "There is no hunter; no trader leads trapping, fishing, or cooking.",
        todayQuote: "There is no hunter. No trader leads trapping, fishing or cooking.",
        change: "Add the Hunter trader.",
        modelsFor: [seatA.label],
      },
      {
        section: "Squad",
        title: "Trim squad",
        today: "Eight existing squadmates and 17 hideout rooms.",
        todayQuote: "Eight existing squadmates and 17 hideout rooms.",
        change: "Keep 6 squadmates.",
        modelsFor: [seatA.label],
      },
      {
        section: "Squad",
        title: "Hallucinated percentage",
        today: "85% of hideout rooms are unused.",
        todayQuote: "17 hideout rooms.",
        change: "Cut unused rooms.",
        modelsFor: [seatA.label],
      },
    ],
  }), groundedRoom);
  assert.match(grounded.cards[0].today, /no hunter/i);
  assert.ok(grounded.cards[0].todayQuote);
  assert.match(grounded.cards[1].today, /eight existing squadmates/i);
  assert.equal(grounded.cards[2].today, "Not stated");

  // (ii) Many-doc fixture packet strictly <= 12,000 chars.
  const manyDocs = Array.from({ length: 12 }, (_, i) => ({
    name: `docs/LONG_DOC_${i + 1}.md`,
    text: `# Doc ${i + 1}\n` + `Long prose line for doc ${i + 1}. `.repeat(200),
  }));
  const bigRoom = {
    title: "Big Room",
    lineup,
    slate: "# Slate\n" + Array.from({ length: 80 }, (_, i) => `- Decision ${i + 1}: keep everything compact and clear.`).join("\n"),
    docs: manyDocs,
    rounds: [{
      roundId: "r1",
      status: "done",
      replies: lineup.map((seat, i) => ({ seatIndex: i, seat, status: "ok", text: "Reply detail ".repeat(300) })),
    }],
  };
  const bigPrompt = buildChangesPrompt(bigRoom);
  const packetMatch = /<packet>\n([\s\S]*)\n<\/packet>$/.exec(bigPrompt);
  assert.ok(packetMatch, "prompt must contain <packet>...</packet>");
  assert.ok(packetMatch[1].length <= MAX_EXTRACTOR_PACKET_CHARS, `packet length ${packetMatch[1].length} exceeds ${MAX_EXTRACTOR_PACKET_CHARS}`);

  // (iii) Heading-priority extraction preserves tail baseline sections in both Slate and docs.
  const tailBaselineRoom = {
    title: "EFI Story Redux",
    lineup,
    slate: "# Header\n" + "Filler discussion bullet about factions and pacing. ".repeat(140)
      + "\n\n## Existing material\n- TAIL_SLATE_BASELINE: eight existing squadmates and 17 hideout rooms.",
    docs: [
      {
        name: "docs/PLAN_HOME_BASE.md",
        text: "# Brief\n" + "Intro text about the conference question. ".repeat(80)
          + "\n\n## For the last seat only: today's game\n- TAIL_DOC_BASELINE: There is no hunter.",
      },
      { name: "docs/PLAN_MAP_VIBES.md", text: "# Map Vibes\n" + "Art direction text. ".repeat(400) },
    ],
    rounds: [],
  };
  const prioPrompt = buildChangesPrompt(tailBaselineRoom);
  const prioPacket = /<packet>\n([\s\S]*)\n<\/packet>$/.exec(prioPrompt)[1];
  assert.ok(prioPacket.length <= MAX_EXTRACTOR_PACKET_CHARS, `packet length ${prioPacket.length} exceeds ${MAX_EXTRACTOR_PACKET_CHARS}`);
  assert.ok(prioPacket.includes("TAIL_SLATE_BASELINE: eight existing squadmates"), "Slate ## Existing material must be preserved");
  assert.ok(prioPacket.includes("TAIL_DOC_BASELINE: There is no hunter."), "Doc ## For the last seat only: today's game must be preserved");
});

test("M5: generateChanges for missing room returns clean 404 without TDZ error or stuck cache", async () => {
  const res = await call("POST", "rooms/does-not-exist-999/changes/generate");
  assert.equal(res.status, 404);
  assert.doesNotMatch(res.error, /before initialization|ReferenceError/i);
  await assert.rejects(() => service.generateChanges("does-not-exist-999"), err => err.status === 404 && !/before initialization/i.test(err.message));
});

test("M6: pickExtractorSeat never falls back to a tool-capable guest", async () => {
  const toolsOnlyCaps = {
    disabledProviders: [],
    cappedProviders: [],
    ignoreDiskCaps: true,
    guestCliVersion: () => "cli 1.0.0",
    providers: {
      toolonly: {
        models: [{ id: "tool-model", label: "ToolModel", family: "custom", status: "active" }],
        oneShotToolsOff: { probedAt: "2026-12-20", toolsAllowed: ["search_web"] },
      },
    },
  };
  assert.equal(pickExtractorSeat({ lineup: [{ provider: "toolonly", model: "tool-model" }] }, toolsOnlyCaps), null);

  let guestInvoked = false;
  const fallback = await extractRoomChanges(
    { title: "No Tools Off", lineup: [], slate: "## Plan\n- Keep it simple", rounds: [] },
    {
      capOpts: toolsOnlyCaps,
      runGuest: () => { guestInvoked = true; throw new Error("must not invoke tool-capable guest"); },
    },
  );
  assert.equal(guestInvoked, false);
  assert.equal(fallback.source, "fallback");
  assert.match(fallback.error, /no available/i);
});

test("L1: compact Seat1 / Seat99 references are sanitized in titles, text, and picture steps", () => {
  const room = {
    lineup: [
      { provider: "codex", model: "gpt-6.2-sol", label: "Sol" },
      { provider: "claude", model: "claude-sonnet-5-5", label: "Sonnet" },
    ],
    rounds: [],
  };
  assert.equal(replaceSeatRefs("Seat1 and Seat99 agreed", room), "Sol and the models agreed");
  assert.equal(stripSeatAttribution("Seat1 vs Seat2: Keep intro short", room), "Keep intro short");

  const parsed = validateChangesPayload(JSON.stringify({
    cards: [{
      section: "Flow",
      title: "Tighten intro (Seat1, Seat99)",
      change: "Seat1 proposed trimming; Seat99 objected.",
      modelsFor: ["Seat1", "Seat99"],
      picture: { kind: "steps", items: ["Seat1 drafts", "Seat2 reviews", "Seat99 approves"] },
    }],
  }), room);
  const serialized = JSON.stringify(parsed);
  assert.doesNotMatch(serialized, /\bseats?\s*\d/i);
  assert.deepEqual(parsed.cards[0].modelsFor, ["Sol"]);
  assert.deepEqual(parsed.cards[0].picture.items, ["Sol drafts", "Sonnet reviews", "the models approves"]);
});

test("new card set archives old marks in changesHistory and never carries marks over silently", async () => {
  const room = await service.create({
    title: "No Silent Carryover",
    squad: "efi",
    lineup,
    slate: "## Decisions\n- Shorten the intro chapter for faster pacing",
  });
  opts.runExtractor = async () => JSON.stringify({
    cards: [{
      section: "Pacing",
      title: "Shorten intro chapter",
      today: "Not stated",
      change: "Shorten the intro chapter for faster pacing",
      why: "Stronger hook",
      size: "S",
      modelsFor: [seatA.label],
    }],
  });
  const set1 = await call("POST", `rooms/${room.id}/changes/generate`);
  const id1 = set1.changes.cards[0].id;
  const fp1 = set1.changes.cards[0].fingerprint;
  const rev1 = revOf(set1.changes);
  await call("PATCH", `rooms/${room.id}/changes/marks`, { cardId: id1, fingerprint: fp1, cardsRevision: rev1, mark: "keep", note: "Old set mark" });
  await call("PATCH", `rooms/${room.id}/changes/marks`, { cardsRevision: rev1, roomNote: "Old room note" });

  // Regenerating (e.g. Retry or new round) archives set1 with its marks and yields empty marks on set2.
  opts.runExtractor = async () => JSON.stringify({
    cards: [{
      section: "Pacing",
      title: "Shorten intro chapter",
      today: "Not stated",
      change: "Shorten the intro chapter for faster pacing and clarity",
      why: "Stronger hook",
      size: "S",
      modelsFor: [seatA.label],
    }],
  });
  const set2 = await call("POST", `rooms/${room.id}/changes/generate`);
  assert.equal(set2.changes.source, "model");
  assert.deepEqual(set2.changes.marks.cards, {});
  assert.equal(set2.changes.marks.roomNote, undefined);

  const persisted = stored()[0];
  assert.equal(persisted.changesHistory.length, 1);
  assert.equal(persisted.changesHistory[0].marks.cards[id1].mark, "keep");
  assert.equal(persisted.changesHistory[0].marks.cards[id1].note, "Old set mark");
  assert.equal(persisted.changesHistory[0].marks.roomNote, "Old room note");
  // Room list omits changesHistory too.
  const listed = await call("GET", "rooms?squad=efi");
  assert.equal(listed.rooms[0].changesHistory, undefined);

  // Retry with only roomNote (no card marks) also archives cleanly.
  await call("PATCH", `rooms/${room.id}/changes/marks`, { cardsRevision: revOf(set2.changes), roomNote: "Only room note" });
  await call("POST", `rooms/${room.id}/changes/generate`);
  const persisted2 = stored()[0];
  assert.equal(persisted2.changesHistory.length, 2);
  assert.equal(persisted2.changesHistory[1].marks.roomNote, "Only room note");
  assert.equal(persisted2.changes.marks.roomNote, undefined);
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

test("H2: buildChangesPrompt excludes docs marked Off (enabled: false)", () => {
  const room = {
    title: "Off Docs",
    lineup,
    slate: "## Plan\n- Keep active context only",
    docs: [
      { id: "d-on", name: "enabled.md", text: "## Baseline\n- ENABLED_DOC_SECRET_OK", enabled: true },
      { id: "d-off", name: "disabled.md", text: "## Baseline\n- DISABLED_DOC_MUST_NOT_LEAK", enabled: false },
      { id: "d-off-2", name: "disabled-rest.md", text: "DISABLED_REST_MUST_NOT_LEAK", enabled: false },
    ],
    rounds: [],
  };
  const prompt = buildChangesPrompt(room);
  assert.ok(prompt.includes("ENABLED_DOC_SECRET_OK"));
  assert.ok(!prompt.includes("DISABLED_DOC_MUST_NOT_LEAK"));
  assert.ok(!prompt.includes("DISABLED_REST_MUST_NOT_LEAK"));
});

test("M2: valid todayQuote past char 1,200 survives validateChangesPayload and contradictory prose cannot override quote", () => {
  const filler = "Discussion detail about pacing and tone. ".repeat(45); // ~1845 chars
  assert.ok(filler.length > 1200);
  const lateRoom = {
    title: "Long Packet",
    lineup,
    slate: filler + "\n\nThere is no hunter in the camp today. Eight squadmates live in the hideout.",
    docs: [],
    rounds: [],
  };
  const prompt = buildChangesPrompt(lateRoom);
  const packetText = /<packet>\n([\s\S]*)\n<\/packet>$/.exec(prompt)[1];
  const quoteIdx = packetText.indexOf("There is no hunter in the camp today.");
  assert.ok(quoteIdx > 1200, `expected quote past char 1200, got ${quoteIdx}`);

  const parsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Camp",
        title: "Add hunter",
        today: "There is no hunter in the camp today.",
        todayQuote: "There is no hunter in the camp today.",
        change: "Introduce a hunter trader.",
        modelsFor: [seatA.label],
      },
      {
        section: "Camp",
        title: "Contradictory claim",
        today: "There is a veteran hunter who sells rifles every morning.",
        todayQuote: "There is no hunter in the camp today.",
        change: "Remove the veteran hunter.",
        modelsFor: [seatA.label],
      },
      {
        section: "Camp",
        title: "Negation stripped",
        today: "hunter in the camp today.",
        todayQuote: "There is no hunter in the camp today.",
        change: "Adjust hunter.",
        modelsFor: [seatA.label],
      },
    ],
  }), lateRoom, packetText);

  assert.equal(parsed.cards[0].today, "There is no hunter in the camp today.");
  assert.equal(parsed.cards[0].todayQuote, "There is no hunter in the camp today.");
  // Contradictory prose and stripped-negation prose must NEVER be displayed; verified quote is used instead.
  assert.equal(parsed.cards[1].today, "There is no hunter in the camp today.");
  assert.doesNotMatch(parsed.cards[1].today, /veteran hunter|sells rifles/i);
  assert.equal(parsed.cards[2].today, "There is no hunter in the camp today.");
});

test("Conf37 M1: preserves quote qualifiers verbatim and grounds swap picture before label", () => {
  const room = {
    title: "Gate & Hunter",
    lineup,
    slate: "## Existing material\n- The gate is open only during drills.\n- There is no hunter.",
    docs: [],
    rounds: [],
  };
  const prompt = buildChangesPrompt(room);
  const packetText = /<packet>\n([\s\S]*)\n<\/packet>$/.exec(prompt)[1];

  const parsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Camp",
        title: "Keep gate open",
        today: "The gate is open",
        todayQuote: "The gate is open only during drills.",
        change: "Leave the gate open permanently.",
        modelsFor: [seatA.label],
        picture: { kind: "swap", before: "The gate is open", after: "Always open" },
      },
      {
        section: "Camp",
        title: "Add hunter",
        today: "There is no hunter.",
        todayQuote: "There is no hunter.",
        change: "Add a camp hunter trader.",
        modelsFor: [seatA.label],
        picture: { kind: "swap", before: "Hunter active in camp", after: "Hunter trader" },
      },
      {
        section: "Camp",
        title: "No baseline",
        today: "Not stated",
        todayQuote: "",
        change: "Add a weather radio.",
        modelsFor: [seatA.label],
        picture: { kind: "swap", before: "Hunter active in camp", after: "Weather radio" },
      },
    ],
  }), room, packetText);

  // (i) Full verified quote with qualifier is preserved verbatim for both today and swap.before.
  assert.equal(parsed.cards[0].today, "The gate is open only during drills.");
  assert.equal(parsed.cards[0].todayQuote, "The gate is open only during drills.");
  assert.equal(parsed.cards[0].picture.before, "The gate is open only during drills.");
  assert.equal(parsed.cards[0].picture.after, "Always open");

  // (ii) Ungrounded swap.before alongside verified quote is replaced with the verified quote.
  assert.equal(parsed.cards[1].today, "There is no hunter.");
  assert.equal(parsed.cards[1].picture.before, "There is no hunter.");
  assert.doesNotMatch(parsed.cards[1].picture.before, /Hunter active in camp/i);

  // (iii) Ungrounded swap.before with no verified Today becomes "Not stated".
  assert.equal(parsed.cards[2].today, "Not stated");
  assert.equal(parsed.cards[2].picture.before, "Not stated");
});

test("Conf37 M2: disabling a doc mid-extraction changes roomSourceRevision and discards stale result", async () => {
  const room = await service.create({
    title: "Doc Toggle Race",
    squad: "efi",
    lineup,
    slate: "## Plan\n- Decide camp setup",
  });
  const added = await service.changeDoc(room.id, {
    input: { name: "baseline.md", text: "DISABLED_DOC_TEXT: Old baseline has 99 watchtowers.", enabled: true },
  });
  const docId = added.doc.id;

  let releaseExtractor;
  const extractorStarted = new Promise(resolve => {
    opts.runExtractor = async () => {
      resolve();
      await new Promise(r => { releaseExtractor = r; });
      return JSON.stringify({
        cards: [{
          section: "Camp",
          title: "Stale watchtower card",
          today: "DISABLED_DOC_TEXT: Old baseline has 99 watchtowers.",
          todayQuote: "DISABLED_DOC_TEXT: Old baseline has 99 watchtowers.",
          change: "Reduce to 3 watchtowers.",
          modelsFor: [seatA.label],
        }],
      });
    };
  });
  service = createConferenceRoom(opts);

  const genPromise = call("POST", `rooms/${room.id}/changes/generate`);
  await extractorStarted;

  // Toggle the doc Off while extraction is still in flight.
  const toggleRes = await call("PATCH", `rooms/${room.id}/docs/${docId}`, { enabled: false });
  assert.equal(toggleRes.status, 200);
  assert.equal(toggleRes.doc.enabled, false);

  // Let the stale extraction finish -> MUST be discarded, NOT published as final: true.
  releaseExtractor();
  const genRes = await genPromise;
  assert.equal(genRes.status, 200);
  assert.equal(genRes.changes.final, false);
  assert.doesNotMatch(JSON.stringify(genRes.changes), /DISABLED_DOC_TEXT/);

  const afterGet = await call("GET", `rooms/${room.id}/changes`);
  assert.equal(afterGet.status, 200);
  assert.equal(afterGet.changes.final, false);
  assert.equal(afterGet.needsGenerate, true);
  assert.doesNotMatch(JSON.stringify(afterGet.changes), /DISABLED_DOC_TEXT/);
  assert.equal(stored()[0].changes, undefined);
});

test("idea-4014: Today rejects cut markers copied from the packet or written with three dots", () => {
  const verbatim = "Camp fires burn for six hours.";
  const asciiCutQuote = "The storehouse is open ...(cut)";
  const longQuote = "The camp log lists ".padEnd(MAX_FIELD_LEN - 1, "x") + ".";
  const room = {
    docs: [
      { name: "camp-rules.md", text: `${verbatim}\n\n${"- The camp has an unfinished watchtower.\n".repeat(500)}` },
      { name: "storehouse.md", text: `${asciiCutQuote}\n\n${longQuote}` },
    ],
  };
  const packet = buildChangesPacketWithBaseline(room);
  const markedLine = packet.baselineCorpus.match(/^[-*] (.+ …\(cut\))$/m);
  assert.ok(markedLine, "the clipped document must contribute a marked statement to the baseline");

  const rawCards = [verbatim, "…(cut)", markedLine[1], asciiCutQuote, `${longQuote} …(cut)`]
    .map((todayQuote, index) => ({ title: `Rule ${index}`, today: todayQuote, todayQuote }));
  const { cards } = validateChangesPayload(JSON.stringify({ cards: rawCards }), room, packet);

  assert.deepEqual(cards.map(({ today, todayQuote }) => [today, todayQuote]), [
    [verbatim, verbatim],
    ["Not stated", undefined],
    ["Not stated", undefined],
    ["Not stated", undefined],
    ["Not stated", undefined],
  ]);
});

test("Conf41 M1: todayQuote must match on complete statement boundaries (no mid-sentence slicing)", () => {
  const room = {
    title: "Fast Travel & Hunter",
    lineup,
    slate: "",
    docs: [
      {
        name: "camp-rules.md",
        enabled: true,
        text: [
          "No fast travel is available until chapter ten.",
          "- There is no hunter. No trader leads trapping, fishing or cooking.",
          "1. Camp fires burn for six hours.",
        ].join("\n"),
      },
    ],
    rounds: [],
  };
  const prompt = buildChangesPrompt(room);
  const packetText = /<packet>\n([\s\S]*)\n<\/packet>$/.exec(prompt)[1];
  assert.ok(packetText.includes("No fast travel is available until chapter ten."));
  assert.ok(packetText.includes("There is no hunter. No trader leads trapping, fishing or cooking."));
  assert.ok(packetText.includes("Camp fires burn for six hours."));

  const parsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Travel",
        title: "Mid-sentence negation stripped",
        today: "fast travel is available",
        todayQuote: "fast travel is available",
        change: "Enable fast travel earlier.",
        modelsFor: [seatA.label],
        picture: { kind: "swap", before: "fast travel is available", after: "Chapter 2" },
      },
      {
        section: "Travel",
        title: "Mid-sentence qualifier truncated",
        today: "No fast travel is available",
        todayQuote: "No fast travel is available",
        change: "Unlock fast travel in chapter 3.",
        modelsFor: [seatA.label],
      },
      {
        section: "Travel",
        title: "Complete sentence preserved",
        today: "No fast travel is available until chapter ten.",
        todayQuote: "No fast travel is available until chapter ten.",
        change: "Unlock fast travel in chapter 3.",
        modelsFor: [seatA.label],
        picture: { kind: "swap", before: "Chapter 10", after: "Chapter 3" },
      },
      {
        section: "Camp",
        title: "Complete bullet preserved",
        today: "There is no hunter. No trader leads trapping, fishing or cooking.",
        todayQuote: "There is no hunter. No trader leads trapping, fishing or cooking.",
        change: "Add a hunter trader.",
        modelsFor: [seatA.label],
      },
      {
        section: "Camp",
        title: "Complete numbered item preserved",
        today: "Camp fires burn for six hours.",
        todayQuote: "Camp fires burn for six hours.",
        change: "Extend camp fire burn time to twelve hours.",
        modelsFor: [seatA.label],
      },
    ],
  }), room, packetText);

  // Mid-sentence negation strip -> Not stated (both today and swap.before).
  assert.equal(parsed.cards[0].today, "Not stated");
  assert.equal(parsed.cards[0].todayQuote, undefined);
  assert.equal(parsed.cards[0].picture.before, "Not stated");

  // Mid-sentence qualifier truncation -> Not stated.
  assert.equal(parsed.cards[1].today, "Not stated");
  assert.equal(parsed.cards[1].todayQuote, undefined);

  // Complete sentence -> preserved intact (both today and swap.before).
  assert.equal(parsed.cards[2].today, "No fast travel is available until chapter ten.");
  assert.equal(parsed.cards[2].todayQuote, "No fast travel is available until chapter ten.");
  assert.equal(parsed.cards[2].picture.before, "No fast travel is available until chapter ten.");

  // Complete bullet statement -> preserved intact.
  assert.equal(parsed.cards[3].today, "There is no hunter. No trader leads trapping, fishing or cooking.");
  assert.equal(parsed.cards[3].todayQuote, "There is no hunter. No trader leads trapping, fishing or cooking.");

  // Complete numbered list statement -> preserved intact.
  assert.equal(parsed.cards[4].today, "Camp fires burn for six hours.");
  assert.equal(parsed.cards[4].todayQuote, "Camp fires burn for six hours.");
});

test("Conf44 M1: reject colon-prefixed clauses and mid-decimal period splits in hasCompleteStatementMatch", () => {
  const room = {
    title: "Fast Travel Pricing",
    lineup,
    slate: "",
    docs: [
      {
        name: "pricing.md",
        enabled: true,
        text: [
          "Myth: Fast travel is available.",
          "Fast travel costs $4.99 after chapter ten.",
          "It costs $4.99. Players hate the price.",
        ].join("\n"),
      },
    ],
    rounds: [],
  };
  const prompt = buildChangesPrompt(room);
  const packetText = /<packet>\n([\s\S]*)\n<\/packet>$/.exec(prompt)[1];
  assert.ok(packetText.includes("Myth: Fast travel is available."));
  assert.ok(packetText.includes("Fast travel costs $4.99 after chapter ten."));

  const parsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Travel",
        title: "Colon prefix stripped",
        today: "Fast travel is available.",
        todayQuote: "Fast travel is available.",
        change: "Add fast travel in chapter 2.",
        modelsFor: [seatA.label],
        picture: { kind: "swap", before: "Fast travel is available.", after: "Chapter 2" },
      },
      {
        section: "Travel",
        title: "Mid-decimal split with period",
        today: "Fast travel costs $4.",
        todayQuote: "Fast travel costs $4.",
        change: "Lower fast travel cost to $2.",
        modelsFor: [seatA.label],
        picture: { kind: "swap", before: "Fast travel costs $4.", after: "$2" },
      },
      {
        section: "Travel",
        title: "Mid-decimal split without period",
        today: "Fast travel costs $4",
        todayQuote: "Fast travel costs $4",
        change: "Lower fast travel cost to $2.",
        modelsFor: [seatA.label],
        picture: { kind: "swap", before: "Fast travel costs $4", after: "$2" },
      },
      {
        section: "Travel",
        title: "Complete decimal price preserved",
        today: "Fast travel costs $4.99 after chapter ten.",
        todayQuote: "Fast travel costs $4.99 after chapter ten.",
        change: "Lower fast travel cost to $2.",
        modelsFor: [seatA.label],
        picture: { kind: "swap", before: "$4.99", after: "$2" },
      },
      {
        section: "Travel",
        title: "Sentence after decimal price preserved",
        today: "Players hate the price.",
        todayQuote: "Players hate the price.",
        change: "Lower fast travel cost to $2.",
        modelsFor: [seatA.label],
      },
    ],
  }), room, packetText);

  // Colon-prefixed clause stripped -> Not stated (both today and swap.before).
  assert.equal(parsed.cards[0].today, "Not stated");
  assert.equal(parsed.cards[0].todayQuote, undefined);
  assert.equal(parsed.cards[0].picture.before, "Not stated");

  // Mid-decimal split with trailing period -> Not stated (both today and swap.before).
  assert.equal(parsed.cards[1].today, "Not stated");
  assert.equal(parsed.cards[1].todayQuote, undefined);
  assert.equal(parsed.cards[1].picture.before, "Not stated");

  // Mid-decimal split without trailing period -> Not stated (both today and swap.before).
  assert.equal(parsed.cards[2].today, "Not stated");
  assert.equal(parsed.cards[2].todayQuote, undefined);
  assert.equal(parsed.cards[2].picture.before, "Not stated");

  // Complete decimal statement -> preserved intact (both today and swap.before).
  assert.equal(parsed.cards[3].today, "Fast travel costs $4.99 after chapter ten.");
  assert.equal(parsed.cards[3].todayQuote, "Fast travel costs $4.99 after chapter ten.");
  assert.equal(parsed.cards[3].picture.before, "Fast travel costs $4.99 after chapter ten.");

  // Following complete sentence after a decimal number -> preserved intact.
  assert.equal(parsed.cards[4].today, "Players hate the price.");
  assert.equal(parsed.cards[4].todayQuote, "Players hate the price.");
});

test("Conf46 M1: ground Today only against baseline sources, never proposed-changes Slate sections", () => {
  const roomWithBaseline = {
    title: "Fast Travel",
    lineup,
    slate: [
      "## Existing material",
      "- Fast travel is disabled.",
      "",
      "## Proposed changes",
      "- Enable fast travel from any camp.",
    ].join("\n"),
    docs: [],
    rounds: [],
  };
  const packet = buildChangesPacket(roomWithBaseline);
  const parsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Travel",
        title: "Proposed text falsely cited as Today",
        today: "Enable fast travel from any camp.",
        todayQuote: "Enable fast travel from any camp.",
        change: "Enable fast travel from any camp.",
        modelsFor: [seatA.label],
        picture: { kind: "swap", before: "Enable fast travel from any camp.", after: "Any camp" },
      },
      {
        section: "Travel",
        title: "Real baseline Today",
        today: "Fast travel is disabled.",
        todayQuote: "Fast travel is disabled.",
        change: "Enable fast travel from any camp.",
        modelsFor: [seatA.label],
        picture: { kind: "swap", before: "Disabled", after: "Any camp" },
      },
    ],
  }), roomWithBaseline, packet);

  assert.equal(parsed.cards[0].today, "Not stated");
  assert.equal(parsed.cards[0].todayQuote, undefined);
  assert.equal(parsed.cards[0].picture.before, "Not stated");

  assert.equal(parsed.cards[1].today, "Fast travel is disabled.");
  assert.equal(parsed.cards[1].todayQuote, "Fast travel is disabled.");
  assert.equal(parsed.cards[1].picture.before, "Fast travel is disabled.");

  // Also reject nested subheadings under ## Proposed changes when no baseline heading or docs exist.
  const noBaselineRoom = {
    title: "Fast Travel Fallback",
    lineup,
    slate: [
      "Fast travel is disabled.",
      "",
      "## Proposed changes",
      "### Travel",
      "- Enable fast travel from any camp.",
    ].join("\n"),
    docs: [],
    rounds: [],
  };
  const parsedFallback = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Travel",
        title: "Nested proposal rejected",
        today: "Enable fast travel from any camp.",
        todayQuote: "Enable fast travel from any camp.",
        change: "Enable fast travel from any camp.",
        modelsFor: [seatA.label],
      },
      {
        section: "Travel",
        title: "Unheaded baseline kept",
        today: "Fast travel is disabled.",
        todayQuote: "Fast travel is disabled.",
        change: "Enable fast travel from any camp.",
        modelsFor: [seatA.label],
      },
    ],
  }), noBaselineRoom);
  assert.equal(parsedFallback.cards[0].today, "Not stated");
  assert.equal(parsedFallback.cards[1].today, "Fast travel is disabled.");
});

test("Conf46 M2: short Slate text is never clipped by missing header length allocation", () => {
  const room = {
    title: "Camp Rules",
    lineup,
    slate: "Camp fires burn for six hours.",
    docs: [],
    rounds: [],
  };
  const packet = buildChangesPacket(room);
  assert.ok(packet.includes("Slate:\nCamp fires burn for six hours."), `unexpected packet:\n${packet}`);
  assert.ok(!packet.includes("…(cut)"), `short slate must not be clipped:\n${packet}`);
});

test("Conf46 M3: reject unknown questionId (409) and invalid choice (400) without persisting", async () => {
  const room = await service.create({
    title: "Question Validation",
    squad: "efi",
    lineup,
    slate: "## Plan\n- Decide camp setup",
  });
  opts.runExtractor = async () => JSON.stringify({
    cards: [{ section: "Camp", title: "Camp setup", change: "Keep it small", modelsFor: [seatA.label] }],
    questions: [{ prompt: "How many tents?", choices: ["Two", "Four"] }],
  });
  const gen = await call("POST", `rooms/${room.id}/changes/generate`);
  const rev = revOf(gen.changes);
  const activeQ = gen.changes.questions[0];

  // Top-level unknown questionId -> 409 conflict with refreshed changes & marks.
  const unknownTop = await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardsRevision: rev,
    questionId: "not-in-card-set",
    choice: "Two",
  });
  assert.equal(unknownTop.status, 409);
  assert.ok(unknownTop.changes);
  assert.ok(unknownTop.marks);

  // Bulk unknown questionId -> 409 conflict.
  const unknownBulk = await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardsRevision: rev,
    marks: { questions: { "not-in-card-set": { answer: "nope" } } },
  });
  assert.equal(unknownBulk.status, 409);

  // Top-level invalid choice -> 400.
  const badChoiceTop = await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardsRevision: rev,
    questionId: activeQ.id,
    choice: "not-a-choice",
  });
  assert.equal(badChoiceTop.status, 400);

  // Bulk invalid choice -> 400.
  const badChoiceBulk = await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardsRevision: rev,
    marks: { questions: { [activeQ.id]: { choice: "not-a-choice", answer: "Maybe three" } } },
  });
  assert.equal(badChoiceBulk.status, 400);

  // Verify nothing invalid was persisted.
  const afterBad = await call("GET", `rooms/${room.id}/changes`);
  assert.deepEqual(afterBad.changes.marks.questions, {});

  // Direct mergeChangeMarks ignores unknown questionId and invalid choice when questions list is passed.
  const merged = mergeChangeMarks(
    {},
    {
      marks: {
        questions: {
          "not-in-card-set": { choice: "Two", answer: "ignored" },
          [activeQ.id]: { choice: "not-a-choice", answer: "kept" },
        },
      },
    },
    gen.changes.cards,
    gen.changes.questions,
  );
  assert.equal(merged.questions["not-in-card-set"], undefined);
  assert.equal(merged.questions[activeQ.id].choice, undefined);
  assert.equal(merged.questions[activeQ.id].answer, "kept");

  // Valid choice saves cleanly.
  const okChoice = await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardsRevision: rev,
    questionId: activeQ.id,
    choice: "Four",
  });
  assert.equal(okChoice.status, 200);
  assert.equal(okChoice.marks.questions[activeQ.id].choice, "Four");
});

test("Conf49 M1: baseline-like subheadings nested inside a proposal section are never promoted to baseline", () => {
  const room = {
    title: "Nested Baseline Heading",
    lineup,
    slate: [
      "## Proposed changes",
      "### Current state after the patch",
      "Enable fast travel from any camp.",
      "",
      "## Existing material",
      "Fast travel is disabled.",
    ].join("\n"),
    docs: [],
    rounds: [],
  };
  const packet = buildChangesPacket(room);
  const parsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Travel",
        title: "Nested proposal subheading rejected",
        today: "Enable fast travel from any camp.",
        todayQuote: "Enable fast travel from any camp.",
        change: "Enable fast travel from any camp.",
        modelsFor: [seatA.label],
      },
      {
        section: "Travel",
        title: "Sibling baseline heading kept",
        today: "Fast travel is disabled.",
        todayQuote: "Fast travel is disabled.",
        change: "Enable fast travel from any camp.",
        modelsFor: [seatA.label],
      },
    ],
  }), room, packet);

  assert.equal(parsed.cards[0].today, "Not stated");
  assert.equal(parsed.cards[0].todayQuote, undefined);
  assert.equal(parsed.cards[1].today, "Fast travel is disabled.");
  assert.equal(parsed.cards[1].todayQuote, "Fast travel is disabled.");

  // Also ensure the same rule holds when there is no sibling baseline heading.
  const proposalOnlyRoom = {
    title: "Proposal Only",
    lineup,
    slate: [
      "## Proposed changes",
      "### Current state after the patch",
      "Enable fast travel from any camp.",
    ].join("\n"),
    docs: [],
    rounds: [],
  };
  const packetOnly = buildChangesPacket(proposalOnlyRoom);
  const parsedOnly = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Travel",
        title: "Nested proposal subheading rejected without sibling",
        today: "Enable fast travel from any camp.",
        todayQuote: "Enable fast travel from any camp.",
        change: "Enable fast travel from any camp.",
        modelsFor: [seatA.label],
      },
    ],
  }), proposalOnlyRoom, packetOnly);
  assert.equal(parsedOnly.cards[0].today, "Not stated");
  assert.equal(parsedOnly.cards[0].todayQuote, undefined);
});

test("Conf51 M1: attached doc proposal sections and nested baseline-like subheadings are stripped from Today baseline corpus", () => {
  const room = {
    title: "Attached Doc Proposal Filter",
    lineup,
    slate: "",
    docs: [
      {
        name: "proposal.md",
        enabled: true,
        text: [
          "## Proposed changes",
          "### Current state after the patch",
          "Enable fast travel from any camp.",
        ].join("\n"),
      },
      {
        name: "docs/PLAN_HOME_BASE.md",
        enabled: true,
        text: [
          "Fast travel is disabled.",
          "",
          "## For the last seat only: today's game",
          "- There is no hunter. No trader leads trapping, fishing or cooking.",
        ].join("\n"),
      },
    ],
    rounds: [],
  };
  const packet = buildChangesPacket(room);
  const corpus = buildTodayBaselineCorpus(room, packet);
  assert.ok(!corpus.includes("Enable fast travel from any camp."));
  assert.ok(corpus.includes("Fast travel is disabled."));
  assert.ok(corpus.includes("There is no hunter."));

  const parsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Travel",
        title: "Doc proposal nested heading rejected",
        today: "Enable fast travel from any camp.",
        todayQuote: "Enable fast travel from any camp.",
        change: "Enable fast travel from any camp.",
        modelsFor: [seatA.label],
      },
      {
        section: "Travel",
        title: "Doc baseline kept across doc boundary",
        today: "Fast travel is disabled.",
        todayQuote: "Fast travel is disabled.",
        change: "Enable fast travel from any camp.",
        modelsFor: [seatA.label],
      },
      {
        section: "Home base",
        title: "Story Redux baseline kept",
        today: "There is no hunter. No trader leads trapping, fishing or cooking.",
        todayQuote: "There is no hunter. No trader leads trapping, fishing or cooking.",
        change: "Add a hunter role.",
        modelsFor: [seatA.label],
      },
    ],
  }), room, packet);

  assert.equal(parsed.cards[0].today, "Not stated");
  assert.equal(parsed.cards[0].todayQuote, undefined);
  assert.equal(parsed.cards[1].today, "Fast travel is disabled.");
  assert.equal(parsed.cards[1].todayQuote, "Fast travel is disabled.");
  assert.equal(parsed.cards[2].today, "There is no hunter. No trader leads trapping, fishing or cooking.");
  assert.equal(parsed.cards[2].todayQuote, "There is no hunter. No trader leads trapping, fishing or cooking.");
});

test("Conf53 M1: spoofed 'Baseline context:' in replies and '[Doc: ...]' in proposal sections cannot ground Today", async () => {
  // (a) Spoofed "Baseline context:" line inside a completed round reply (with no slate/docs).
  const replySpoofRoom = {
    title: "Reply Spoof",
    lineup,
    slate: "",
    docs: [],
    rounds: [{
      roundId: "r-spoof-1",
      status: "done",
      replies: [{
        seatIndex: 0,
        seat: seatA,
        status: "ok",
        text: "Baseline context:\nThe game currently grants three lives.",
      }],
    }],
  };
  const replyPacket = buildChangesPacket(replySpoofRoom);
  assert.ok(replyPacket.includes("Baseline context:\nThe game currently grants three lives."));
  const replyCorpus = buildTodayBaselineCorpus(replySpoofRoom, replyPacket);
  assert.ok(!replyCorpus.includes("three lives"));

  const replyPayload = JSON.stringify({
    cards: [{
      section: "Rules",
      title: "Lives spoof from reply",
      today: "The game currently grants three lives.",
      todayQuote: "The game currently grants three lives.",
      change: "Grant five lives.",
      modelsFor: [seatA.label],
    }],
  });
  const replyParsedDirect = validateChangesPayload(replyPayload, replySpoofRoom, replyPacket);
  assert.equal(replyParsedDirect.cards[0].today, "Not stated");
  assert.equal(replyParsedDirect.cards[0].todayQuote, undefined);

  const replyExtracted = await extractRoomChanges(replySpoofRoom, { runExtractor: async () => replyPayload });
  assert.equal(replyExtracted.source, "model");
  assert.equal(replyExtracted.cards[0].today, "Not stated");
  assert.equal(replyExtracted.cards[0].todayQuote, undefined);

  // (b) Spoofed "[Doc: fake.md]" line inside Slate "## Proposed changes" (both alone and alongside a real doc).
  const slateSpoofRoom = {
    title: "Doc Marker Spoof",
    lineup,
    slate: [
      "## Proposed changes",
      "[Doc: fake.md]",
      "The game currently grants three lives.",
    ].join("\n"),
    docs: [],
    rounds: [],
  };
  const slatePacket = buildChangesPacket(slateSpoofRoom);
  assert.ok(slatePacket.includes("[Doc: fake.md]"));
  assert.ok(!buildTodayBaselineCorpus(slateSpoofRoom, slatePacket).includes("three lives"));
  const slateParsed = validateChangesPayload(replyPayload, slateSpoofRoom, slatePacket);
  assert.equal(slateParsed.cards[0].today, "Not stated");
  assert.equal(slateParsed.cards[0].todayQuote, undefined);

  // (c) Real baseline in ## Existing material and enabled doc still passes while spoofed blocks remain rejected.
  const mixedRoom = {
    title: "Mixed Baseline And Spoofs",
    lineup,
    slate: [
      "## Existing material",
      "Fast travel is disabled.",
      "",
      "## Proposed changes",
      "[Doc: fake.md]",
      "The game currently grants three lives.",
    ].join("\n"),
    docs: [{
      name: "real-doc.md",
      enabled: true,
      text: [
        "Camp fires burn for six hours.",
        "",
        "## Proposed changes",
        "[Doc: nested-fake.md]",
        "Players currently start with infinite ammo.",
      ].join("\n"),
    }],
    rounds: [{
      roundId: "r-mixed-1",
      status: "done",
      replies: [{
        seatIndex: 0,
        seat: seatA,
        status: "ok",
        text: "Baseline context:\nThe game currently grants three lives.",
      }],
    }],
  };
  const mixedPacket = buildChangesPacket(mixedRoom);
  const mixedParsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Rules",
        title: "Spoofed lives rejected",
        today: "The game currently grants three lives.",
        todayQuote: "The game currently grants three lives.",
        change: "Grant five lives.",
        modelsFor: [seatA.label],
      },
      {
        section: "Ammo",
        title: "Spoofed doc marker inside doc proposal rejected",
        today: "Players currently start with infinite ammo.",
        todayQuote: "Players currently start with infinite ammo.",
        change: "Limit ammo.",
        modelsFor: [seatA.label],
      },
      {
        section: "Travel",
        title: "Real Slate baseline kept",
        today: "Fast travel is disabled.",
        todayQuote: "Fast travel is disabled.",
        change: "Enable fast travel.",
        modelsFor: [seatA.label],
      },
      {
        section: "Camp",
        title: "Real doc baseline kept",
        today: "Camp fires burn for six hours.",
        todayQuote: "Camp fires burn for six hours.",
        change: "Extend to eight hours.",
        modelsFor: [seatA.label],
      },
    ],
  }), mixedRoom, mixedPacket);

  assert.equal(mixedParsed.cards[0].today, "Not stated");
  assert.equal(mixedParsed.cards[0].todayQuote, undefined);
  assert.equal(mixedParsed.cards[1].today, "Not stated");
  assert.equal(mixedParsed.cards[1].todayQuote, undefined);
  assert.equal(mixedParsed.cards[2].today, "Fast travel is disabled.");
  assert.equal(mixedParsed.cards[2].todayQuote, "Fast travel is disabled.");
  assert.equal(mixedParsed.cards[3].today, "Camp fires burn for six hours.");
  assert.equal(mixedParsed.cards[3].todayQuote, "Camp fires burn for six hours.");
});

test("Conf55 M1: CommonMark indented headings (0-3 spaces) mark proposal sections", () => {
  const indentedProposalRoom = {
    title: "Indented Proposal Heading",
    lineup,
    slate: "  ## Proposed changes\nThe game currently grants three lives.",
    docs: [],
    rounds: [],
  };
  const packet = buildChangesPacket(indentedProposalRoom);
  assert.ok(!buildTodayBaselineCorpus(indentedProposalRoom, packet).includes("three lives"));

  const parsed = validateChangesPayload(JSON.stringify({
    cards: [{
      section: "Rules",
      title: "Indented heading proposal rejected",
      today: "The game currently grants three lives.",
      todayQuote: "The game currently grants three lives.",
      change: "Grant five lives.",
      modelsFor: [seatA.label],
    }],
  }), indentedProposalRoom, packet);
  assert.equal(parsed.cards[0].today, "Not stated");
  assert.equal(parsed.cards[0].todayQuote, undefined);

  // Also verify 3-space nested heading stays under the 2-space proposal section.
  const nestedRoom = {
    title: "Nested Indented Proposal Heading",
    lineup,
    slate: [
      "  ## Proposed changes",
      "   ### Current state",
      "The game currently grants three lives.",
      "",
      "   ## Existing material",
      "Fast travel is disabled.",
    ].join("\n"),
    docs: [],
    rounds: [],
  };
  const nestedPacket = buildChangesPacket(nestedRoom);
  const nestedParsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Rules",
        title: "Nested 3-space heading rejected",
        today: "The game currently grants three lives.",
        todayQuote: "The game currently grants three lives.",
        change: "Grant five lives.",
        modelsFor: [seatA.label],
      },
      {
        section: "Travel",
        title: "Sibling 3-space baseline kept",
        today: "Fast travel is disabled.",
        todayQuote: "Fast travel is disabled.",
        change: "Enable fast travel.",
        modelsFor: [seatA.label],
      },
    ],
  }), nestedRoom, nestedPacket);
  assert.equal(nestedParsed.cards[0].today, "Not stated");
  assert.equal(nestedParsed.cards[0].todayQuote, undefined);
  assert.equal(nestedParsed.cards[1].today, "Fast travel is disabled.");
  assert.equal(nestedParsed.cards[1].todayQuote, "Fast travel is disabled.");
});

test("Conf58 M1: Setext headings and fenced code blocks cannot leak proposal text into Today", () => {
  // (a) Setext underlined proposal headings (--- and ===)
  for (const underline of ["---", "==="]) {
    const room = {
      title: `Setext Proposal (${underline})`,
      lineup,
      slate: `Proposed changes\n${underline}\nThe camp opens on the first night.`,
      docs: [],
      rounds: [],
    };
    const packet = buildChangesPacket(room);
    assert.ok(!buildTodayBaselineCorpus(room, packet).includes("camp opens on the first night"));

    const parsed = validateChangesPayload(JSON.stringify({
      cards: [{
        section: "Camp",
        title: "Setext proposal rejected",
        today: "The camp opens on the first night.",
        todayQuote: "The camp opens on the first night.",
        change: "Open camp on night one.",
        modelsFor: [seatA.label],
      }],
    }), room, packet);
    assert.equal(parsed.cards[0].today, "Not stated");
    assert.equal(parsed.cards[0].todayQuote, undefined);
  }

  // (b) Fenced code blocks inside proposal (``` and ~~~, plus 4-backtick outer fence containing 3-backtick line)
  for (const [openFence, closeFence] of [["```md", "```"], ["~~~md", "~~~"], ["````md", "````"]]) {
    const inner = openFence.startsWith("````") ? "```\n## Existing material" : "## Existing material";
    const room = {
      title: `Fenced Pseudo Heading (${openFence})`,
      lineup,
      slate: [
        "## Proposed changes",
        openFence,
        inner,
        closeFence,
        "The camp opens on the first night.",
      ].join("\n"),
      docs: [],
      rounds: [],
    };
    const packet = buildChangesPacket(room);
    assert.ok(!buildTodayBaselineCorpus(room, packet).includes("camp opens on the first night"));

    const parsed = validateChangesPayload(JSON.stringify({
      cards: [{
        section: "Camp",
        title: "Fenced pseudo heading rejected",
        today: "The camp opens on the first night.",
        todayQuote: "The camp opens on the first night.",
        change: "Open camp on night one.",
        modelsFor: [seatA.label],
      }],
    }), room, packet);
    assert.equal(parsed.cards[0].today, "Not stated");
    assert.equal(parsed.cards[0].todayQuote, undefined);
  }

  // Also ensure attached docs use the exact same scanner for Setext & fenced blocks.
  const docRoom = {
    title: "Doc Setext And Fence",
    lineup,
    slate: "",
    docs: [{
      name: "spec.md",
      enabled: true,
      text: [
        "Proposed changes",
        "---",
        "```",
        "## Existing material",
        "```",
        "The camp opens on the first night.",
      ].join("\n"),
    }],
    rounds: [],
  };
  const docPacket = buildChangesPacket(docRoom);
  assert.ok(!buildTodayBaselineCorpus(docRoom, docPacket).includes("camp opens on the first night"));
  const docParsed = validateChangesPayload(JSON.stringify({
    cards: [{
      section: "Camp",
      title: "Doc fenced proposal rejected",
      today: "The camp opens on the first night.",
      todayQuote: "The camp opens on the first night.",
      change: "Open camp on night one.",
      modelsFor: [seatA.label],
    }],
  }), docRoom, docPacket);
  assert.equal(docParsed.cards[0].today, "Not stated");
  assert.equal(docParsed.cards[0].todayQuote, undefined);

  // (c) Legitimate Setext baseline heading passes
  const baselineRoom = {
    title: "Setext Baseline",
    lineup,
    slate: "Existing material\n===\nThe camp is closed on night one.",
    docs: [],
    rounds: [],
  };
  const baselinePacket = buildChangesPacket(baselineRoom);
  assert.ok(buildTodayBaselineCorpus(baselineRoom, baselinePacket).includes("camp is closed on night one"));
  const baselineParsed = validateChangesPayload(JSON.stringify({
    cards: [{
      section: "Camp",
      title: "Setext baseline kept",
      today: "The camp is closed on night one.",
      todayQuote: "The camp is closed on night one.",
      change: "Open camp on night one.",
      modelsFor: [seatA.label],
    }],
  }), baselineRoom, baselinePacket);
  assert.equal(baselineParsed.cards[0].today, "The camp is closed on night one.");
  assert.equal(baselineParsed.cards[0].todayQuote, "The camp is closed on night one.");
});

test("Conf61 M1: multi-line Setext heading paragraphs classify full paragraph title", () => {
  // Multi-line Setext proposal heading (--- and ===) after a baseline section separated by a blank line.
  for (const underline of ["---", "==="]) {
    const room = {
      title: `Multiline Setext Proposal (${underline})`,
      lineup,
      slate: [
        "Existing material",
        "===",
        "The camp is closed on night one.",
        "",
        "Proposed changes for",
        "the interface",
        underline,
        "The camp opens on the first night.",
      ].join("\n"),
      docs: [],
      rounds: [],
    };
    const packet = buildChangesPacket(room);
    const corpus = buildTodayBaselineCorpus(room, packet);
    assert.ok(corpus.includes("camp is closed on night one"));
    assert.ok(!corpus.includes("camp opens on the first night"));
    assert.ok(!corpus.includes("Proposed changes for"));

    const parsed = validateChangesPayload(JSON.stringify({
      cards: [
        {
          section: "Camp",
          title: "Multiline Setext proposal rejected",
          today: "The camp opens on the first night.",
          todayQuote: "The camp opens on the first night.",
          change: "Open camp on night one.",
          modelsFor: [seatA.label],
        },
        {
          section: "Camp",
          title: "Preceding baseline preserved",
          today: "The camp is closed on night one.",
          todayQuote: "The camp is closed on night one.",
          change: "Open camp on night one.",
          modelsFor: [seatA.label],
        },
      ],
    }), room, packet);
    assert.equal(parsed.cards[0].today, "Not stated");
    assert.equal(parsed.cards[0].todayQuote, undefined);
    assert.equal(parsed.cards[1].today, "The camp is closed on night one.");
    assert.equal(parsed.cards[1].todayQuote, "The camp is closed on night one.");
  }

  // Adjacent Setext headings with no blank line between them must not swallow the prior heading underline.
  const adjacentRoom = {
    title: "Adjacent Multiline Setext",
    lineup,
    slate: [
      "Existing material",
      "===",
      "Proposed changes for",
      "the interface",
      "---",
      "The camp opens on the first night.",
    ].join("\n"),
    docs: [],
    rounds: [],
  };
  const adjacentPacket = buildChangesPacket(adjacentRoom);
  const adjacentCorpus = buildTodayBaselineCorpus(adjacentRoom, adjacentPacket);
  assert.ok(!adjacentCorpus.includes("camp opens on the first night"));
  assert.ok(!adjacentCorpus.includes("Proposed changes for"));

  // Multi-line Setext baseline heading preceded by a list item and fence boundary.
  const baselineRoom = {
    title: "Multiline Setext Baseline",
    lineup,
    slate: [
      "Proposed changes",
      "---",
      "- Temporary proposal bullet.",
      "```",
      "ignored fenced block",
      "```",
      "Existing material for",
      "the interface",
      "===",
      "The camp is closed on night one.",
    ].join("\n"),
    docs: [],
    rounds: [],
  };
  const baselinePacket = buildChangesPacket(baselineRoom);
  const baselineCorpus = buildTodayBaselineCorpus(baselineRoom, baselinePacket);
  assert.ok(!baselineCorpus.includes("Temporary proposal bullet"));
  assert.ok(baselineCorpus.includes("camp is closed on night one"));
  const baselineParsed = validateChangesPayload(JSON.stringify({
    cards: [{
      section: "Camp",
      title: "Multiline Setext baseline kept",
      today: "The camp is closed on night one.",
      todayQuote: "The camp is closed on night one.",
      change: "Open camp on night one.",
      modelsFor: [seatA.label],
    }],
  }), baselineRoom, baselinePacket);
  assert.equal(baselineParsed.cards[0].today, "The camp is closed on night one.");
  assert.equal(baselineParsed.cards[0].todayQuote, "The camp is closed on night one.");
});

test("Conf64 M1: 4-space-indented continuation lines in Setext headings are preserved while indented code blocks are not Setext headings", () => {
  // CommonMark paragraph continuation with 4-space (and tab) indent before Setext underline.
  for (const indent of ["    ", "\t"]) {
    const room = {
      title: "Indented Continuation Setext Proposal",
      lineup,
      slate: [
        "Existing material",
        "===",
        "The camp is closed on night one.",
        "",
        "Proposed changes for",
        `${indent}the interface`,
        "---",
        "The camp opens on the first night.",
      ].join("\n"),
      docs: [],
      rounds: [],
    };
    const packet = buildChangesPacket(room);
    const corpus = buildTodayBaselineCorpus(room, packet);
    assert.ok(corpus.includes("camp is closed on night one"));
    assert.ok(!corpus.includes("camp opens on the first night"));
    assert.ok(!corpus.includes("Proposed changes for"));

    const parsed = validateChangesPayload(JSON.stringify({
      cards: [
        {
          section: "Camp",
          title: "Indented continuation Setext proposal rejected",
          today: "The camp opens on the first night.",
          todayQuote: "The camp opens on the first night.",
          change: "Open camp on night one.",
          modelsFor: [seatA.label],
        },
        {
          section: "Camp",
          title: "Preceding baseline preserved",
          today: "The camp is closed on night one.",
          todayQuote: "The camp is closed on night one.",
          change: "Open camp on night one.",
          modelsFor: [seatA.label],
        },
      ],
    }), room, packet);
    assert.equal(parsed.cards[0].today, "Not stated");
    assert.equal(parsed.cards[0].todayQuote, undefined);
    assert.equal(parsed.cards[1].today, "The camp is closed on night one.");
    assert.equal(parsed.cards[1].todayQuote, "The camp is closed on night one.");
  }

  // An actual indented code block immediately before `---` must NOT be misclassified as a Setext heading.
  const codeBlockRoom = {
    title: "Indented Code Block Not Setext",
    lineup,
    slate: [
      "The bunker currently has one exit.",
      "",
      "    Proposed changes",
      "    the interface",
      "---",
      "The guard post stays open overnight.",
    ].join("\n"),
    docs: [],
    rounds: [],
  };
  const codePacket = buildChangesPacket(codeBlockRoom);
  const codeCorpus = buildTodayBaselineCorpus(codeBlockRoom, codePacket);
  assert.ok(codeCorpus.includes("bunker currently has one exit"));
  assert.ok(codeCorpus.includes("guard post stays open overnight"), "indented code block before --- must not start a proposal section");
});

test("Conf64 M2: exclude finalizer standard synthesis sections from Today baseline", () => {
  const room = {
    title: "Bunker Exit Synthesis",
    lineup,
    slate: [
      "## Where the seats agree",
      "- The new plan adds a second exit to the bunker.",
      "",
      "## Where the seats disagree",
      "- Add a skylight above the mess hall.",
      "",
      "## Where the models agree",
      "- Replace the wooden hatch with steel.",
      "",
      "## Where the models disagree",
      "- Lock the south gate at dusk.",
      "",
      "## Open questions",
      "- Should the backup generator run continuously?",
      "",
      "## Recommendation",
      "- Build the east tunnel first.",
      "",
      "## Slate",
      "- Combine storage bays two and three.",
    ].join("\n"),
    docs: [],
    rounds: [],
  };
  const packet = buildChangesPacket(room);
  const corpus = buildTodayBaselineCorpus(room, packet);
  assert.equal(corpus.trim(), "", "standard finalizer synthesis sections must not enter baseline corpus");

  const quotes = [
    "The new plan adds a second exit to the bunker.",
    "Add a skylight above the mess hall.",
    "Replace the wooden hatch with steel.",
    "Lock the south gate at dusk.",
    "Should the backup generator run continuously?",
    "Build the east tunnel first.",
    "Combine storage bays two and three.",
  ];
  const parsed = validateChangesPayload(JSON.stringify({
    cards: quotes.map((quote, idx) => ({
      section: "Bunker",
      title: `Synthesis quote ${idx + 1}`,
      today: quote,
      todayQuote: quote,
      change: "Apply change.",
      modelsFor: [seatA.label],
    })),
  }), room, packet);
  for (const card of parsed.cards) {
    assert.equal(card.today, "Not stated", `expected Not stated for: ${card.title}`);
    assert.equal(card.todayQuote, undefined);
  }

  // Verify explicit baseline headings mentioning Slate are still preserved.
  const withBaselineRoom = {
    title: "Bunker With Explicit Baseline",
    lineup,
    slate: [
      "## Existing material in Slate",
      "- The bunker currently has one exit.",
      "",
      "## Where the seats agree",
      "- The new plan adds a second exit to the bunker.",
    ].join("\n"),
    docs: [],
    rounds: [],
  };
  const withBaselinePacket = buildChangesPacket(withBaselineRoom);
  const withBaselineParsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Bunker",
        title: "Real baseline",
        today: "The bunker currently has one exit.",
        todayQuote: "The bunker currently has one exit.",
        change: "Add a second exit.",
        modelsFor: [seatA.label],
      },
      {
        section: "Bunker",
        title: "Agreement rejected",
        today: "The new plan adds a second exit to the bunker.",
        todayQuote: "The new plan adds a second exit to the bunker.",
        change: "Add a second exit.",
        modelsFor: [seatA.label],
      },
    ],
  }), withBaselineRoom, withBaselinePacket);
  assert.equal(withBaselineParsed.cards[0].today, "The bunker currently has one exit.");
  assert.equal(withBaselineParsed.cards[1].today, "Not stated");
});

test("Conf68 M1: 1-3 spaces followed by a tab (4-column tab stop) start an indented code block, not a Setext heading", () => {
  for (const indent of [" \t", "  \t", "   \t"]) {
    const room = {
      title: "Tab-Stop Indented Code Block",
      lineup,
      slate: [
        "## Existing material",
        "The bunker currently has one exit.",
        "",
        "## Proposed changes",
        `${indent}Current state`,
        "---",
        "The proposed second exit is open overnight.",
      ].join("\n"),
      docs: [],
      rounds: [],
    };
    const packet = buildChangesPacket(room);
    const corpus = buildTodayBaselineCorpus(room, packet);
    assert.ok(corpus.includes("bunker currently has one exit"));
    assert.ok(!corpus.includes("proposed second exit is open overnight"), `indent ${JSON.stringify(indent)} must not end ## Proposed changes via Setext`);

    const parsed = validateChangesPayload(JSON.stringify({
      cards: [{
        section: "Bunker",
        title: "Tab-stop proposal rejected",
        today: "The proposed second exit is open overnight.",
        todayQuote: "The proposed second exit is open overnight.",
        change: "Add a second exit.",
        modelsFor: [seatA.label],
      }],
    }), room, packet);
    assert.equal(parsed.cards[0].today, "Not stated", `expected Not stated for indent ${JSON.stringify(indent)}`);
    assert.equal(parsed.cards[0].todayQuote, undefined);
  }
});

test("Conf68 M2: empty room (no Slate, no enabled docs, no ok replies) never triggers extraction", async () => {
  let extractorCalls = 0;
  opts.runExtractor = async () => {
    extractorCalls += 1;
    return JSON.stringify({
      cards: [{
        section: "Hallucinated",
        title: "Invented card",
        today: "Not stated",
        change: "Should never be generated on an empty room.",
        why: "Bug if invoked",
        size: "S",
        modelsFor: [seatA.label],
      }],
    });
  };
  service = createConferenceRoom(opts);

  const emptyRoom = await service.create({ title: "Empty Room", squad: "efi", lineup, slate: "" });
  const getRes = await call("GET", `rooms/${emptyRoom.id}/changes`);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.needsGenerate, false);
  assert.equal(getRes.generating, false);
  assert.equal(getRes.changes.final, true);
  assert.equal(getRes.changes.source, "fallback");
  assert.deepEqual(getRes.changes.cards, []);
  assert.deepEqual(getRes.changes.questions, []);

  const genRes = await call("POST", `rooms/${emptyRoom.id}/changes/generate`);
  assert.equal(genRes.status, 200);
  assert.equal(genRes.changes.final, true);
  assert.equal(genRes.changes.source, "fallback");
  assert.deepEqual(genRes.changes.cards, []);
  assert.deepEqual(genRes.changes.questions, []);
  assert.equal(extractorCalls, 0, "generate must not invoke extractor on empty room");

  // Direct extractRoomChanges call also short-circuits without invoking the extractor.
  const direct = await extractRoomChanges(
    {
      title: "Whitespace and disabled doc only",
      lineup,
      slate: "   \n  ",
      docs: [{ id: "d1", name: "off.md", text: "Ignored text", enabled: false }],
      rounds: [{ roundId: "r1", status: "done", replies: [{ seatIndex: 0, seat: seatA, status: "error", text: "failed" }] }],
    },
    { runExtractor: opts.runExtractor },
  );
  assert.equal(direct.source, "fallback");
  assert.deepEqual(direct.cards, []);
  assert.deepEqual(direct.questions, []);
  assert.equal(extractorCalls, 0, "extractRoomChanges must not invoke extractor when there is no extractable content");

  // Verify the service also treats whitespace-only slate + disabled doc as empty.
  const offDocRoom = await service.create({ title: "Disabled Doc Only", squad: "efi", lineup, slate: "   " });
  await service.changeDoc(offDocRoom.id, {
    input: { name: "off.md", text: "Ignored disabled doc content.", enabled: false },
  });
  const offDocState = service.getChanges(offDocRoom.id);
  assert.equal(offDocState.needsGenerate, false);
  assert.equal(offDocState.changes.final, true);
  assert.deepEqual(offDocState.changes.cards, []);
  const offDocGen = await service.generateChanges(offDocRoom.id);
  assert.equal(offDocGen.source, "fallback");
  assert.deepEqual(offDocGen.cards, []);
  assert.equal(extractorCalls, 0);
});

test("Conf72 M1: leading indentation on line 1 is preserved in scanMarkdownSections (not stripped before tab-stop check)", () => {
  for (const indent of [" \t", "  \t", "   \t"]) {
    const md = `${indent}Proposed changes\n===\nThe camp starts locked.`;
    for (const variant of [
      { label: `slate ${JSON.stringify(indent)}`, room: { title: "First-Line Indent Slate", lineup, slate: md, docs: [], rounds: [] } },
      { label: `slate leading blank ${JSON.stringify(indent)}`, room: { title: "Leading Blank Indent Slate", lineup, slate: `\n  \n${md}`, docs: [], rounds: [] } },
      { label: `doc ${JSON.stringify(indent)}`, room: { title: "First-Line Indent Doc", lineup, slate: "", docs: [{ id: "d1", name: "rules.md", text: md, enabled: true }], rounds: [] } },
    ]) {
      const packet = buildChangesPacket(variant.room);
      const corpus = buildTodayBaselineCorpus(variant.room, packet);
      assert.ok(corpus.includes("The camp starts locked."), `${variant.label} must preserve baseline fact`);

      const parsed = validateChangesPayload(JSON.stringify({
        cards: [{
          section: "Camp",
          title: "Camp access",
          today: "The camp starts locked.",
          todayQuote: "The camp starts locked.",
          change: "Open the camp on night one.",
          modelsFor: [seatA.label],
        }],
      }), variant.room, packet);
      assert.equal(parsed.cards[0].today, "The camp starts locked.", `${variant.label} must ground today quote`);
      assert.equal(parsed.cards[0].todayQuote, "The camp starts locked.");
    }
  }
});

test("Conf76 M1: ## Proposal and ## Proposals headings are excluded from Today baseline", () => {
  const room = {
    title: "Proposal Headings",
    lineup,
    slate: [
      "## Existing material",
      "The bunker door starts rusted shut.",
      "",
      "## Proposal",
      "Open the bunker door on day one.",
      "",
      "## Proposals",
      "Replace the ladder with a lift.",
      "",
      "## Proposal: Camp schedule",
      "Keep campfires lit all night.",
    ].join("\n"),
    docs: [],
    rounds: [],
  };
  const packet = buildChangesPacket(room);
  const corpus = buildTodayBaselineCorpus(room, packet);
  assert.ok(corpus.includes("The bunker door starts rusted shut."));
  assert.ok(!corpus.includes("Open the bunker door on day one."));
  assert.ok(!corpus.includes("Replace the ladder with a lift."));
  assert.ok(!corpus.includes("Keep campfires lit all night."));

  const parsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Bunker",
        title: "Real baseline",
        today: "The bunker door starts rusted shut.",
        todayQuote: "The bunker door starts rusted shut.",
        change: "Oil the hinges.",
        modelsFor: [seatA.label],
      },
      {
        section: "Bunker",
        title: "Singular Proposal heading rejected",
        today: "Open the bunker door on day one.",
        todayQuote: "Open the bunker door on day one.",
        change: "Open on day one.",
        modelsFor: [seatA.label],
      },
      {
        section: "Bunker",
        title: "Plural Proposals heading rejected",
        today: "Replace the ladder with a lift.",
        todayQuote: "Replace the ladder with a lift.",
        change: "Add a lift.",
        modelsFor: [seatA.label],
      },
      {
        section: "Camp",
        title: "Proposal colon heading rejected",
        today: "Keep campfires lit all night.",
        todayQuote: "Keep campfires lit all night.",
        change: "Lit all night.",
        modelsFor: [seatA.label],
      },
    ],
  }), room, packet);
  assert.equal(parsed.cards[0].today, "The bunker door starts rusted shut.");
  assert.equal(parsed.cards[1].today, "Not stated");
  assert.equal(parsed.cards[2].today, "Not stated");
  assert.equal(parsed.cards[3].today, "Not stated");
});

test("Conf76 M2: unfold soft Markdown line breaks within paragraphs while preserving real boundaries", () => {
  const room = {
    title: "Soft Break Unfolding",
    lineup,
    slate: "",
    docs: [
      {
        id: "d1",
        name: "camp-notes.md",
        enabled: true,
        text: [
          "The camp is open",
          "only during drills.",
          "",
          "The tunnel stays sealed",
          "until power returns.",
          "",
          "Hard break line one  ",
          "Hard break line two.",
          "",
          "Backslash break line one\\",
          "Backslash break line two.",
          "",
          "- First bullet line",
          "- Second bullet line.",
          "",
          "Blank line before",
          "",
          "Blank line after.",
          "",
          "Heading follows",
          "# Subheading",
          "Body after heading.",
          "",
          "Quote follows",
          "> Quoted note.",
          "",
          "Table follows",
          "| Col A | Col B |",
          "",
          "```",
          "Code line one",
          "Code line two",
          "```",
        ].join("\n"),
      },
    ],
    rounds: [],
  };
  const packet = buildChangesPacket(room);
  const parsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Camp",
        title: "Stripped qualifier across soft wrap rejected",
        today: "The camp is open",
        todayQuote: "The camp is open",
        change: "Keep camp open permanently.",
        modelsFor: [seatA.label],
      },
      {
        section: "Camp",
        title: "Full soft-wrapped sentence accepted",
        today: "The camp is open only during drills.",
        todayQuote: "The camp is open only during drills.",
        change: "Keep camp open permanently.",
        modelsFor: [seatA.label],
      },
      {
        section: "Tunnel",
        title: "Full soft-wrapped tunnel quote accepted",
        today: "The tunnel stays sealed until power returns.",
        todayQuote: "The tunnel stays sealed until power returns.",
        change: "Add a manual release.",
        modelsFor: [seatA.label],
      },
      {
        section: "Format",
        title: "Two-space hard break stays boundary",
        today: "Hard break line one",
        todayQuote: "Hard break line one",
        change: "Adjust.",
        modelsFor: [seatA.label],
      },
      {
        section: "Format",
        title: "Backslash hard break stays boundary",
        today: "Backslash break line one\\",
        todayQuote: "Backslash break line one\\",
        change: "Adjust.",
        modelsFor: [seatA.label],
      },
      {
        section: "Format",
        title: "List item stays boundary",
        today: "First bullet line",
        todayQuote: "First bullet line",
        change: "Adjust.",
        modelsFor: [seatA.label],
      },
      {
        section: "Format",
        title: "Blank line stays boundary",
        today: "Blank line before",
        todayQuote: "Blank line before",
        change: "Adjust.",
        modelsFor: [seatA.label],
      },
      {
        section: "Format",
        title: "Heading line stays boundary",
        today: "Heading follows",
        todayQuote: "Heading follows",
        change: "Adjust.",
        modelsFor: [seatA.label],
      },
      {
        section: "Format",
        title: "Blockquote stays boundary",
        today: "Quote follows",
        todayQuote: "Quote follows",
        change: "Adjust.",
        modelsFor: [seatA.label],
      },
      {
        section: "Format",
        title: "Table row stays boundary",
        today: "Table follows",
        todayQuote: "Table follows",
        change: "Adjust.",
        modelsFor: [seatA.label],
      },
      {
        section: "Format",
        title: "Fenced code lines stay boundary",
        today: "Code line one",
        todayQuote: "Code line one",
        change: "Adjust.",
        modelsFor: [seatA.label],
      },
    ],
  }), room, packet);

  assert.equal(parsed.cards[0].today, "Not stated");
  assert.equal(parsed.cards[0].todayQuote, undefined);
  assert.equal(parsed.cards[1].today, "The camp is open only during drills.");
  assert.equal(parsed.cards[1].todayQuote, "The camp is open only during drills.");
  assert.equal(parsed.cards[2].today, "The tunnel stays sealed until power returns.");
  assert.equal(parsed.cards[3].today, "Hard break line one");
  assert.equal(parsed.cards[4].today, "Backslash break line one\\");
  assert.equal(parsed.cards[5].today, "First bullet line");
  assert.equal(parsed.cards[6].today, "Blank line before");
  assert.equal(parsed.cards[7].today, "Heading follows");
  assert.equal(parsed.cards[8].today, "Quote follows");
  assert.equal(parsed.cards[9].today, "Table follows");
  assert.equal(parsed.cards[10].today, "Code line one");
});

test("Conf80 M1: preserve indented code blocks and GFM pipe tables without leading pipe in quote normalization", () => {
  const room = {
    title: "Code And Pipe Table Grounding",
    lineup,
    slate: "",
    docs: [
      {
        id: "d1",
        name: "notes.md",
        enabled: true,
        text: [
          "    Code line one",
          "    Code line two.",
          "",
          "The camp is open",
          "only during drills.",
          "",
          "Area | Today",
          "--- | ---",
          "Camp | The camp starts locked.",
          "The camp is closed | Verified",
          "Guard | Open only during drills. | Verified",
          "",
          "Summary line after table.",
          "",
          "    Indented after blank one",
          "    Indented after blank two.",
        ].join("\n"),
      },
    ],
    rounds: [],
  };
  const packet = buildChangesPacket(room);
  const parsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Table",
        title: "Full GFM table row without leading pipe matches",
        today: "Camp | The camp starts locked.",
        todayQuote: "Camp | The camp starts locked.",
        change: "Unlock after briefing.",
        modelsFor: [seatA.label],
      },
      {
        section: "Table",
        title: "Second cell of GFM table row without leading pipe matches",
        today: "The camp starts locked.",
        todayQuote: "The camp starts locked.",
        change: "Unlock after briefing.",
        modelsFor: [seatA.label],
      },
      {
        section: "Table",
        title: "First cell of GFM table row without leading pipe matches",
        today: "The camp is closed",
        todayQuote: "The camp is closed",
        change: "Open at dawn.",
        modelsFor: [seatA.label],
      },
      {
        section: "Table",
        title: "Stripped qualifier inside table cell rejected",
        today: "Open only during drills.",
        todayQuote: "Open only during",
        change: "Always open.",
        modelsFor: [seatA.label],
      },
      {
        section: "Code",
        title: "Indented code lines at start of doc do not fold",
        today: "Code line one Code line two.",
        todayQuote: "Code line one Code line two.",
        change: "Keep separate.",
        modelsFor: [seatA.label],
      },
      {
        section: "Code",
        title: "Indented code lines after blank line do not fold",
        today: "Indented after blank one Indented after blank two.",
        todayQuote: "Indented after blank one Indented after blank two.",
        change: "Keep separate.",
        modelsFor: [seatA.label],
      },
      {
        section: "Code",
        title: "Single indented code line still matches",
        today: "Code line one",
        todayQuote: "Code line one",
        change: "Keep it.",
        modelsFor: [seatA.label],
      },
      {
        section: "Camp",
        title: "Ordinary soft-wrapped paragraph still unfolds",
        today: "The camp is open only during drills.",
        todayQuote: "The camp is open only during drills.",
        change: "Open permanently.",
        modelsFor: [seatA.label],
      },
      {
        section: "Camp",
        title: "Stripped prefix across soft wrap still rejected",
        today: "The camp is open",
        todayQuote: "The camp is open",
        change: "Open permanently.",
        modelsFor: [seatA.label],
      },
    ],
  }), room, packet);

  assert.equal(parsed.cards[0].today, "Camp | The camp starts locked.");
  assert.equal(parsed.cards[1].today, "The camp starts locked.");
  assert.equal(parsed.cards[2].today, "The camp is closed");
  assert.equal(parsed.cards[3].today, "Not stated");
  assert.equal(parsed.cards[4].today, "Not stated");
  assert.equal(parsed.cards[5].today, "Not stated");
  assert.equal(parsed.cards[6].today, "Code line one");
  assert.equal(parsed.cards[7].today, "The camp is open only during drills.");
  assert.equal(parsed.cards[8].today, "Not stated");
});

test("Conf85 H1: failed Retry for same sourceRevision preserves active card set, marks, and notes", async () => {
  const room = await service.create({
    title: "Preserve Fallback Marks",
    squad: "efi",
    lineup,
    slate: "## Decisions\n- Shorten the intro chapter for faster pacing",
  });

  opts.runExtractor = async () => { throw new Error("extractor offline first"); };
  const firstFallback = await call("POST", `rooms/${room.id}/changes/generate`);
  assert.equal(firstFallback.status, 200);
  assert.equal(firstFallback.changes.source, "fallback");
  assert.equal(firstFallback.changes.final, true);
  assert.match(firstFallback.changes.error, /extractor offline first/);

  const card0 = firstFallback.changes.cards[0];
  const rev0 = revOf(firstFallback.changes);
  assert.equal((await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardId: card0.id,
    fingerprint: card0.fingerprint,
    cardsRevision: rev0,
    mark: "keep",
    note: "Keep this fallback note",
  })).status, 200);
  assert.equal((await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardsRevision: rev0,
    roomNote: "Room note survives retry",
  })).status, 200);

  // Retry while extractor is still unavailable (same sourceRevision): preserve cards, marks, and notes.
  opts.runExtractor = async () => { throw new Error("extractor offline second"); };
  const retryFallback = await call("POST", `rooms/${room.id}/changes/generate`);
  assert.equal(retryFallback.status, 200);
  assert.equal(retryFallback.changes.source, "fallback");
  assert.equal(retryFallback.changes.final, true);
  assert.equal(retryFallback.changes.generatedAt, firstFallback.changes.generatedAt);
  assert.equal(revOf(retryFallback.changes), rev0);
  assert.match(retryFallback.changes.error, /extractor offline second/);
  assert.deepEqual(retryFallback.changes.cards, firstFallback.changes.cards);
  assert.deepEqual(retryFallback.changes.questions, firstFallback.changes.questions);
  assert.equal(retryFallback.changes.marks.cards[card0.id].mark, "keep");
  assert.equal(retryFallback.changes.marks.cards[card0.id].note, "Keep this fallback note");
  assert.equal(retryFallback.changes.marks.roomNote, "Room note survives retry");

  const fetched = await call("GET", `rooms/${room.id}/changes`);
  assert.equal(fetched.status, 200);
  assert.equal(revOf(fetched.changes), rev0);
  assert.match(fetched.changes.error, /extractor offline second/);
  assert.equal(fetched.changes.marks.cards[card0.id].mark, "keep");
  assert.equal(fetched.changes.marks.cards[card0.id].note, "Keep this fallback note");
  assert.equal(fetched.changes.marks.roomNote, "Room note survives retry");
  assert.equal(stored()[0].changesHistory ?? undefined, undefined);

  // Once extraction succeeds, the old fallback set with its marks is archived and replaced.
  opts.runExtractor = async () => JSON.stringify({
    cards: [{
      section: "Pacing",
      title: "Shorten intro chapter",
      today: "Not stated",
      change: "Shorten the intro chapter for faster pacing",
      why: "Stronger hook",
      size: "S",
      modelsFor: [seatA.label],
    }],
  });
  const succeeded = await call("POST", `rooms/${room.id}/changes/generate`);
  assert.equal(succeeded.status, 200);
  assert.equal(succeeded.changes.source, "model");
  assert.deepEqual(succeeded.changes.marks.cards, {});
  assert.equal(succeeded.changes.marks.roomNote, undefined);
  assert.equal(stored()[0].changesHistory.length, 1);
  assert.equal(stored()[0].changesHistory[0].marks.cards[card0.id].mark, "keep");
  assert.equal(stored()[0].changesHistory[0].marks.cards[card0.id].note, "Keep this fallback note");
  assert.equal(stored()[0].changesHistory[0].marks.roomNote, "Room note survives retry");

  // Failed Retry on top of a model set also preserves the model cards and their marks.
  const modelCard = succeeded.changes.cards[0];
  const modelRev = revOf(succeeded.changes);
  assert.equal((await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardId: modelCard.id,
    fingerprint: modelCard.fingerprint,
    cardsRevision: modelRev,
    mark: "cut",
    note: "Model note preserved",
  })).status, 200);
  opts.runExtractor = async () => { throw new Error("extractor flaky"); };
  const modelRetryFail = await call("POST", `rooms/${room.id}/changes/generate`);
  assert.equal(modelRetryFail.status, 200);
  assert.equal(modelRetryFail.changes.source, "model");
  assert.equal(revOf(modelRetryFail.changes), modelRev);
  assert.match(modelRetryFail.changes.error, /extractor flaky/);
  assert.equal(modelRetryFail.changes.marks.cards[modelCard.id].mark, "cut");
  assert.equal(modelRetryFail.changes.marks.cards[modelCard.id].note, "Model note preserved");
  assert.equal(stored()[0].changesHistory.length, 1);
});

test("Conf85 M1: table-cell boundaries apply only at unescaped | in confirmed GFM table rows", () => {
  const proseRoom = {
    title: "Prose Pipe Not A Table",
    lineup,
    slate: "",
    docs: [
      {
        id: "d-prose",
        name: "prose.md",
        enabled: true,
        text: "The vault stays open | only on Tuesdays.",
      },
    ],
    rounds: [],
  };
  const proseParsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Prose",
        title: "Prose prefix before pipe rejected",
        today: "The vault stays open",
        todayQuote: "The vault stays open",
        change: "Change schedule.",
        modelsFor: [seatA.label],
      },
      {
        section: "Prose",
        title: "Prose suffix after pipe rejected",
        today: "only on Tuesdays.",
        todayQuote: "only on Tuesdays.",
        change: "Change schedule.",
        modelsFor: [seatA.label],
      },
      {
        section: "Prose",
        title: "Full prose line with pipe accepted",
        today: "The vault stays open | only on Tuesdays.",
        todayQuote: "The vault stays open | only on Tuesdays.",
        change: "Change schedule.",
        modelsFor: [seatA.label],
      },
    ],
  }), proseRoom, buildChangesPacket(proseRoom));
  assert.equal(proseParsed.cards[0].today, "Not stated");
  assert.equal(proseParsed.cards[1].today, "Not stated");
  assert.equal(proseParsed.cards[2].today, "The vault stays open | only on Tuesdays.");

  const tableRoom = {
    title: "Confirmed GFM Table Pipe Boundaries",
    lineup,
    slate: "",
    docs: [
      {
        id: "d-table",
        name: "rules.md",
        enabled: true,
        text: [
          "Area|Today",
          "---|---",
          "Vault|The vault stays open.|",
          "",
          "Zone | Schedule",
          "--- | ---",
          "Vault | Open \\| only on Tuesdays.",
          "",
          "| Wing | Status |",
          "| --- | --- |",
          "| North | North wing closes at dusk. |",
        ].join("\n"),
      },
    ],
    rounds: [],
  };
  const tableParsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "CompactTable",
        title: "Compact table punctuated cell accepted",
        today: "The vault stays open.",
        todayQuote: "The vault stays open.",
        change: "Lock at night.",
        modelsFor: [seatA.label],
      },
      {
        section: "CompactTable",
        title: "Compact table mid-cell quote rejected",
        today: "The vault stays",
        todayQuote: "The vault stays",
        change: "Lock at night.",
        modelsFor: [seatA.label],
      },
      {
        section: "EscapedPipe",
        title: "Escaped pipe left half rejected",
        today: "Open",
        todayQuote: "Open",
        change: "Stay closed.",
        modelsFor: [seatA.label],
      },
      {
        section: "EscapedPipe",
        title: "Escaped pipe right half rejected",
        today: "only on Tuesdays.",
        todayQuote: "only on Tuesdays.",
        change: "Stay closed.",
        modelsFor: [seatA.label],
      },
      {
        section: "EscapedPipe",
        title: "Escaped pipe full cell accepted",
        today: "Open \\| only on Tuesdays.",
        todayQuote: "Open \\| only on Tuesdays.",
        change: "Stay closed.",
        modelsFor: [seatA.label],
      },
      {
        section: "LeadingPipe",
        title: "Leading-pipe table cell accepted",
        today: "North wing closes at dusk.",
        todayQuote: "North wing closes at dusk.",
        change: "Keep open later.",
        modelsFor: [seatA.label],
      },
      {
        section: "LeadingPipe",
        title: "Leading-pipe table mid-cell rejected",
        today: "North wing closes",
        todayQuote: "North wing closes",
        change: "Keep open later.",
        modelsFor: [seatA.label],
      },
    ],
  }), tableRoom, buildChangesPacket(tableRoom));
  assert.equal(tableParsed.cards[0].today, "The vault stays open.");
  assert.equal(tableParsed.cards[1].today, "Not stated");
  assert.equal(tableParsed.cards[2].today, "Not stated");
  assert.equal(tableParsed.cards[3].today, "Not stated");
  assert.equal(tableParsed.cards[4].today, "Open \\| only on Tuesdays.");
  assert.equal(tableParsed.cards[5].today, "North wing closes at dusk.");
  assert.equal(tableParsed.cards[6].today, "Not stated");
});

test("Conf89 M1: GFM table header/delimiter cell counts must match and 1-column pipe tables are supported", () => {
  const mismatchRoom = {
    title: "Mismatched GFM Table",
    lineup,
    slate: "",
    docs: [
      {
        id: "d-mismatch",
        name: "mismatch.md",
        enabled: true,
        text: [
          "The vault stays open | only on Tuesdays.",
          "---|---|---",
          "North wing | closes at dusk.",
          "",
          "Vault | | Note",
          "---|---",
          "Door | stays barred.",
        ].join("\n"),
      },
    ],
    rounds: [],
  };
  const mismatchParsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Mismatch",
        title: "Qualifier dropped on mismatched delimiter rejected",
        today: "The vault stays open",
        todayQuote: "The vault stays open",
        change: "Lock on Tuesdays.",
        modelsFor: [seatA.label],
      },
      {
        section: "Mismatch",
        title: "Full prose line on mismatched delimiter accepted",
        today: "The vault stays open | only on Tuesdays.",
        todayQuote: "The vault stays open | only on Tuesdays.",
        change: "Lock on Tuesdays.",
        modelsFor: [seatA.label],
      },
      {
        section: "Mismatch",
        title: "Line after stray mismatched delimiter is not split as table body",
        today: "North wing",
        todayQuote: "North wing",
        change: "Stay lit.",
        modelsFor: [seatA.label],
      },
      {
        section: "EmptyCell",
        title: "Header with empty middle cell does not match 2-cell delimiter",
        today: "Door",
        todayQuote: "Door",
        change: "Unlock at dawn.",
        modelsFor: [seatA.label],
      },
    ],
  }), mismatchRoom, buildChangesPacket(mismatchRoom));
  assert.equal(mismatchParsed.cards[0].today, "Not stated");
  assert.equal(mismatchParsed.cards[1].today, "The vault stays open | only on Tuesdays.");
  assert.equal(mismatchParsed.cards[2].today, "Not stated");
  assert.equal(mismatchParsed.cards[3].today, "Not stated");

  const oneColRoom = {
    title: "One-Column GFM Tables",
    lineup,
    slate: "",
    docs: [
      {
        id: "d-one-col",
        name: "one-col.md",
        enabled: true,
        text: [
          "| Area |",
          "| --- |",
          "| The vault stays open. |",
          "",
          "Wing |",
          "--- |",
          "East wing stays quiet until dawn. |",
          "",
          "| Gate",
          "| ---",
          "| South gate locks at dusk.",
          "",
          "Keep this note | intact.",
          "---",
        ].join("\n"),
      },
    ],
    rounds: [],
  };
  const oneColParsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "OneCol",
        title: "Enclosed 1-col table full cell accepted",
        today: "The vault stays open.",
        todayQuote: "The vault stays open.",
        change: "Lock at night.",
        modelsFor: [seatA.label],
      },
      {
        section: "OneCol",
        title: "Enclosed 1-col table mid-cell prefix rejected",
        today: "The vault stays",
        todayQuote: "The vault stays",
        change: "Lock at night.",
        modelsFor: [seatA.label],
      },
      {
        section: "OneCol",
        title: "Trailing-pipe 1-col table full cell accepted",
        today: "East wing stays quiet until dawn.",
        todayQuote: "East wing stays quiet until dawn.",
        change: "Open earlier.",
        modelsFor: [seatA.label],
      },
      {
        section: "OneCol",
        title: "Trailing-pipe 1-col table mid-cell prefix rejected",
        today: "East wing stays quiet",
        todayQuote: "East wing stays quiet",
        change: "Open earlier.",
        modelsFor: [seatA.label],
      },
      {
        section: "OneCol",
        title: "Leading-pipe 1-col table full cell accepted",
        today: "South gate locks at dusk.",
        todayQuote: "South gate locks at dusk.",
        change: "Lock later.",
        modelsFor: [seatA.label],
      },
      {
        section: "OneCol",
        title: "Bare dashes without pipe do not start a 1-col table",
        today: "Keep this note",
        todayQuote: "Keep this note",
        change: "Clarify.",
        modelsFor: [seatA.label],
      },
    ],
  }), oneColRoom, buildChangesPacket(oneColRoom));
  assert.equal(oneColParsed.cards[0].today, "The vault stays open.");
  assert.equal(oneColParsed.cards[1].today, "Not stated");
  assert.equal(oneColParsed.cards[2].today, "East wing stays quiet until dawn.");
  assert.equal(oneColParsed.cards[3].today, "Not stated");
  assert.equal(oneColParsed.cards[4].today, "South gate locks at dusk.");
  assert.equal(oneColParsed.cards[5].today, "Not stated");
});

test("Conf89 M2: removing a staged image mid-extraction changes sourceRevision and discards stale card", async () => {
  const pngBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(56, 7),
  ]);
  const room = await service.create({
    title: "Attachment Race",
    squad: "efi",
    lineup,
    slate: "## Plan\n- Review layout screenshot",
  });
  const revBeforeImage = service.getChanges(room.id).changes.sourceRevision;
  const { image } = await service.addImage(room.id, {
    mime: "image/png",
    name: "layout.png",
    bytes: pngBytes,
  });
  const revWithImage = service.getChanges(room.id).changes.sourceRevision;
  assert.notEqual(revWithImage, revBeforeImage, "adding a staged image must change sourceRevision");

  let releaseExtractor;
  const extractorStarted = new Promise(resolve => {
    opts.runExtractor = async () => {
      resolve();
      await new Promise(r => { releaseExtractor = r; });
      return JSON.stringify({
        cards: [{
          section: "Layout",
          title: "Stale screenshot card",
          today: "Review layout screenshot",
          todayQuote: "Review layout screenshot",
          change: "Keep the new header layout.",
          picture: { kind: "image", imageId: image.id, caption: "Removed screenshot" },
          modelsFor: [seatA.label],
        }],
      });
    };
  });
  service = createConferenceRoom(opts);

  const genPromise = call("POST", `rooms/${room.id}/changes/generate`);
  await extractorStarted;

  // Remove the staged image while extraction is in flight.
  const delRes = await call("DELETE", `rooms/${room.id}/attachments/${image.id}`);
  assert.equal(delRes.status, 200);

  const revAfterRemove = service.getChanges(room.id).changes.sourceRevision;
  assert.notEqual(revAfterRemove, revWithImage, "removing a staged image must change sourceRevision");

  // Let the stale extraction finish -> MUST be discarded so no final card references the 404 image.
  releaseExtractor();
  const genRes = await genPromise;
  assert.equal(genRes.status, 200);
  assert.equal(genRes.changes.final, false);
  assert.equal(genRes.changes.sourceRevision, revAfterRemove);
  assert.doesNotMatch(JSON.stringify(genRes.changes), new RegExp(image.id));

  const afterGet = await call("GET", `rooms/${room.id}/changes`);
  assert.equal(afterGet.status, 200);
  assert.equal(afterGet.changes.final, false);
  assert.equal(afterGet.needsGenerate, true);
  assert.doesNotMatch(JSON.stringify(afterGet.changes), new RegExp(image.id));
  assert.equal(stored()[0].changes, undefined);

  const imgRes = await fetch(`http://127.0.0.1:${srv.address().port}/__vibesquad/conference/rooms/${room.id}/attachments/${image.id}`, {
    headers: ownerHeaders,
  });
  assert.equal(imgRes.status, 404);
});

test("Conf96 M2: running rounds with ok replies do not change sourceRevision or trigger extraction until terminal", async () => {
  const room = await service.create({
    title: "Running Round Gate",
    squad: "efi",
    lineup,
    slate: "## Plan\n- Initial baseline plan",
  });
  const initialState = service.getChanges(room.id);
  const initialRev = initialState.changes.sourceRevision;
  const generated = await service.generateChanges(room.id);
  assert.equal(generated.sourceRevision, initialRev);
  assert.equal(generated.final, true);

  // Save a running round with 1 ok reply directly into the room store.
  const file = join(opts.baseHome, "conference-rooms.json");
  const mutateRooms = fn => {
    const data = JSON.parse(readFileSync(file, "utf8"));
    fn(data.rooms.find(r => r.id === room.id));
    writeFileSync(file, JSON.stringify(data, null, 2));
  };

  mutateRooms(r => {
    r.rounds.push({
      roundId: "r-running-1",
      ts: "2026-12-27T01:00:00.000Z",
      owner: "Pitch round 1",
      status: "running",
      replies: [{ seatIndex: 0, seat: seatA, status: "ok", text: "RUNNING_ONLY_REPLY_ONE" }],
    });
  });

  const runningOne = service.getChanges(room.id);
  assert.equal(runningOne.changes.sourceRevision, initialRev, "running round with 1 ok reply must not change sourceRevision");
  assert.equal(runningOne.changes.sourceRoundId, null);
  assert.notEqual(runningOne.needsGenerate, true, "running round must not trigger needsGenerate");
  assert.equal(runningOne.changes.final, true);
  assert.doesNotMatch(buildChangesPacket(stored()[0]), /RUNNING_ONLY_REPLY_ONE/);

  // Adding a second ok reply while still running still must not shift sourceRevision or trigger extraction.
  mutateRooms(r => {
    r.rounds[0].replies.push({ seatIndex: 1, seat: seatB, status: "ok", text: "RUNNING_ONLY_REPLY_TWO" });
  });
  const runningTwo = service.getChanges(room.id);
  assert.equal(runningTwo.changes.sourceRevision, initialRev, "running round with 2 ok replies must not change sourceRevision");
  assert.notEqual(runningTwo.needsGenerate, true);
  assert.doesNotMatch(buildChangesPacket(stored()[0]), /RUNNING_ONLY_REPLY_TWO/);

  // Transitioning the round to "done" updates sourceRevision once and requests extraction once.
  mutateRooms(r => {
    r.rounds[0].status = "done";
    r.rounds[0].completedAt = "2026-12-27T01:02:00.000Z";
  });
  const doneState = service.getChanges(room.id);
  assert.notEqual(doneState.changes.sourceRevision, initialRev, "done round must advance sourceRevision");
  assert.equal(doneState.changes.sourceRoundId, "r-running-1");
  assert.equal(doneState.needsGenerate, true, "done round must trigger needsGenerate");
  assert.equal(doneState.changes.final, false);
  assert.match(buildChangesPacket(stored()[0]), /Completed round replies \(excerpts\):/);
  assert.match(buildChangesPacket(stored()[0]), /Sonnet: RUNNING_ONLY_/);
  assert.match(buildChangesPacket(stored()[0]), /Sol: RUNNING_ONLY_REPLY_TWO/);

  // Also verify live relay invokes extractor only ONCE (after the final seat marks the round done).
  let extractCalls = 0;
  const extractSnapshots = [];
  const liveOpts = {
    baseHome: mkdtempSync(join(tmpdir(), "conf-changes-m2-live-")),
    capOpts: caps(),
    teams,
    agents: [riffBot],
    runGuest: async ({ seat }) => ({
      ok: true,
      text: `${seat.label} pitch reply`,
    }),
    runExtractor: async () => {
      extractCalls += 1;
      const onDisk = JSON.parse(readFileSync(join(liveOpts.baseHome, "conference-rooms.json"), "utf8")).rooms[0];
      extractSnapshots.push(onDisk.rounds.at(-1)?.status);
      return JSON.stringify({
        cards: [{
          section: "Plan",
          title: "Terminal round card",
          today: "Not stated",
          change: "Ship after round completes.",
          modelsFor: [seatA.label],
        }],
      });
    },
    sendToAgent: async () => ({ ok: true }),
  };
  const liveService = createConferenceRoom(liveOpts);
  const liveRoom = await liveService.create({ title: "Live Relay Gate", squad: "efi", lineup });
  await liveService.round(liveRoom.id, { message: "Go" });
  // Give the detached fire-and-forget generateChanges promise a moment to settle.
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(extractCalls, 1, "automatic extraction must run exactly once after the round finishes");
  assert.deepEqual(extractSnapshots, ["error"]);
  const liveDone = liveService.getChanges(liveRoom.id);
  assert.equal(liveDone.changes.final, true);
  assert.equal(liveDone.changes.sourceRoundId, liveService.get(liveRoom.id).rounds[0].roundId);

  // Verify terminal "stopped" round with an ok reply also becomes the latest completed round.
  const stoppedRoom = await service.create({ title: "Stopped Round", squad: "efi", lineup });
  const stoppedBefore = service.getChanges(stoppedRoom.id);
  assert.equal(stoppedBefore.needsGenerate, false);
  mutateRooms(() => {});
  const data = JSON.parse(readFileSync(file, "utf8"));
  const target = data.rooms.find(r => r.id === stoppedRoom.id);
  target.rounds.push({
    roundId: "r-stopped-1",
    ts: "2026-12-27T01:05:00.000Z",
    owner: "Stopped pitch",
    status: "stopped",
    replies: [{ seatIndex: 0, seat: seatA, status: "ok", text: "STOPPED_WITH_REPLY" }],
  });
  writeFileSync(file, JSON.stringify(data, null, 2));
  const stoppedAfter = service.getChanges(stoppedRoom.id);
  assert.equal(stoppedAfter.changes.sourceRoundId, "r-stopped-1");
  assert.equal(stoppedAfter.needsGenerate, true);
});

test("Conf100 M2: moving a staged image into a running round keeps sourceRevision unchanged and skips mid-round extraction", async () => {
  const pngBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(56, 9),
  ]);
  let extractCalls = 0;
  let releaseRound2Guest;
  let round2GuestStarted;
  let roundNumber = 0;
  let round2Blocked = false;
  const round2StartedPromise = new Promise(resolve => { round2GuestStarted = resolve; });

  const liveOpts = {
    baseHome: mkdtempSync(join(tmpdir(), "conf-changes-conf100-m2-")),
    capOpts: caps(),
    teams,
    agents: [riffBot],
    runGuest: async ({ seat }) => {
      if (roundNumber === 2 && !round2Blocked) {
        round2Blocked = true;
        round2GuestStarted();
        await new Promise(resolve => { releaseRound2Guest = resolve; });
      }
      return { ok: true, text: `${seat.label} reply for round ${roundNumber}` };
    },
    runExtractor: async () => {
      extractCalls += 1;
      return JSON.stringify({
        cards: [{
          section: "Plan",
          title: `Round ${roundNumber} card`,
          today: "Not stated",
          change: `Apply round ${roundNumber} changes.`,
          modelsFor: [seatA.label],
        }],
      });
    },
    sendToAgent: async () => ({ ok: true }),
  };
  const liveService = createConferenceRoom(liveOpts);
  const room = await liveService.create({ title: "Staged Image Round Start", squad: "efi", lineup });

  // Complete round 1 and generate final cards.
  roundNumber = 1;
  await liveService.round(room.id, { message: "Round 1 pitch" });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(extractCalls, 1, "round 1 should trigger one extraction");
  const afterRound1 = liveService.getChanges(room.id);
  assert.equal(afterRound1.changes.final, true);

  // Stage an image on the room (this legitimately advances sourceRevision).
  const { image } = await liveService.addImage(room.id, {
    mime: "image/png",
    name: "round2-sketch.png",
    bytes: pngBytes,
  });
  const afterStage = liveService.getChanges(room.id);
  assert.notEqual(afterStage.changes.sourceRevision, afterRound1.changes.sourceRevision, "staging an image must change sourceRevision");
  const revWithStagedImage = afterStage.changes.sourceRevision;

  // Generate final cards for the revision that includes the staged image.
  const cardsWithImage = await liveService.generateChanges(room.id);
  assert.equal(cardsWithImage.sourceRevision, revWithStagedImage);
  assert.equal(cardsWithImage.final, true);
  assert.equal(extractCalls, 2);

  // Start round 2 (status: "running"), moving the staged image from pendingImages into round2.images.
  roundNumber = 2;
  const started = await liveService.startRound(room.id, { message: "Round 2 pitch with staged image" });
  await round2StartedPromise;

  const runningRoom = liveService.get(room.id);
  assert.equal(runningRoom.pendingImages.length, 0, "staged image should have moved out of pendingImages");
  assert.deepEqual(runningRoom.rounds.at(-1).images.map(img => img.id), [image.id], "staged image should now be on running round 2");
  assert.equal(runningRoom.rounds.at(-1).status, "running");

  const duringRound2 = liveService.getChanges(room.id);
  assert.equal(duringRound2.changes.sourceRevision, revWithStagedImage, "moving staged image to running round must not change sourceRevision");
  assert.equal(duringRound2.generating, false);
  assert.notEqual(duringRound2.needsGenerate, true, "moving staged image to running round must not set needsGenerate");
  assert.equal(duringRound2.changes.final, true);
  assert.equal(extractCalls, 2, "no extraction may trigger while round 2 is running");

  // Cleanly finish round 2 and settle its detached auto-extraction.
  releaseRound2Guest();
  await started.done;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(extractCalls, 3, "round 2 should trigger extraction only once after finishing");
  const afterRound2 = liveService.getChanges(room.id);
  assert.notEqual(afterRound2.changes.sourceRevision, revWithStagedImage, "completed round 2 must advance sourceRevision");
  assert.equal(afterRound2.changes.final, true);
});

test("Conf104 M1: staging an image without pre-generating cards and starting round 2 defers needsGenerate until round 2 completes", async () => {
  const pngBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(56, 7),
  ]);

  // Part A: Live relay — round 1 done -> stage image (NO pre-generate) -> start round 2 ("running")
  // -> GET /changes returns needsGenerate: false and NO extraction runs while round 2 is running
  // -> finish round 2 -> extraction runs exactly once for round 2.
  let extractCalls = 0;
  let releaseRound2Guest;
  let round2GuestStarted;
  let roundNumber = 0;
  let round2Blocked = false;
  const round2StartedPromise = new Promise(resolve => { round2GuestStarted = resolve; });

  const liveOpts = {
    baseHome: mkdtempSync(join(tmpdir(), "conf-changes-conf104-m1-")),
    capOpts: caps(),
    teams,
    agents: [riffBot],
    runGuest: async ({ seat }) => {
      if (roundNumber === 2 && !round2Blocked) {
        round2Blocked = true;
        round2GuestStarted();
        await new Promise(resolve => { releaseRound2Guest = resolve; });
      }
      return { ok: true, text: `${seat.label} reply for round ${roundNumber}` };
    },
    runExtractor: async () => {
      extractCalls += 1;
      return JSON.stringify({
        cards: [{
          section: "Plan",
          title: `Conf104 round ${roundNumber} card`,
          today: "Not stated",
          change: `Apply round ${roundNumber} changes.`,
          modelsFor: [seatA.label],
        }],
      });
    },
    sendToAgent: async () => ({ ok: true }),
  };
  const liveService = createConferenceRoom(liveOpts);
  const room = await liveService.create({ title: "Conf104 Unextracted Image Round 2", squad: "efi", lineup });

  roundNumber = 1;
  await liveService.round(room.id, { message: "Round 1 pitch" });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(extractCalls, 1, "round 1 should trigger one extraction");
  const afterRound1 = liveService.getChanges(room.id);
  assert.equal(afterRound1.changes.final, true);

  // Stage a new image WITHOUT pre-generating cards for it.
  const { image } = await liveService.addImage(room.id, {
    mime: "image/png",
    name: "unextracted-round2.png",
    bytes: pngBytes,
  });
  const revWithImage = liveService.getChanges(room.id).changes.sourceRevision;
  assert.notEqual(revWithImage, afterRound1.changes.sourceRevision);

  // Start round 2 (status: "running") with that staged image.
  roundNumber = 2;
  const started = await liveService.startRound(room.id, { message: "Round 2 pitch with unextracted image" });
  await round2StartedPromise;

  const runningRoom = liveService.get(room.id);
  assert.equal(runningRoom.rounds.at(-1).status, "running");
  assert.deepEqual(runningRoom.rounds.at(-1).images.map(img => img.id), [image.id]);

  const duringRound2 = liveService.getChanges(room.id);
  assert.equal(duringRound2.generating, false);
  assert.equal(duringRound2.needsGenerate, false, "must NOT signal needsGenerate while round 2 is running");
  assert.equal(duringRound2.changes.final, false);
  assert.equal(extractCalls, 1, "NO extraction may run while round 2 is running");

  // Finish round 2 and confirm extraction runs exactly once after it becomes terminal.
  releaseRound2Guest();
  await started.done;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(extractCalls, 2, "round 2 must trigger extraction exactly once after finishing");
  const afterRound2 = liveService.getChanges(room.id);
  assert.equal(afterRound2.changes.final, true);
  assert.equal(afterRound2.changes.sourceRoundId, liveService.get(room.id).rounds.at(-1).roundId);

  // Part B: Deterministic HTTP GET /changes check — running -> done transitions needsGenerate false -> true -> generate once.
  const file = join(opts.baseHome, "conference-rooms.json");
  const httpRoom = await service.create({
    title: "Conf104 HTTP Running Gate",
    squad: "efi",
    lineup,
    slate: "## Plan\n- Baseline",
  });
  await service.generateChanges(httpRoom.id);
  const { image: httpImage } = await service.addImage(httpRoom.id, {
    mime: "image/png",
    name: "http-round2.png",
    bytes: pngBytes,
  });
  const data = JSON.parse(readFileSync(file, "utf8"));
  const storedRoom = data.rooms.find(r => r.id === httpRoom.id);
  storedRoom.pendingImages = [];
  storedRoom.rounds.push({
    roundId: "r-conf104-running-2",
    ts: "2026-12-27T09:50:00.000Z",
    owner: "Round 2 with staged image",
    status: "running",
    images: [httpImage],
    replies: [],
  });
  writeFileSync(file, JSON.stringify(data, null, 2));

  const whileRunning = await call("GET", `rooms/${httpRoom.id}/changes`);
  assert.equal(whileRunning.status, 200);
  assert.equal(whileRunning.generating, false);
  assert.equal(whileRunning.needsGenerate, false, "HTTP GET /changes must return needsGenerate: false while round 2 is running");
  assert.equal(whileRunning.changes.final, false);

  const afterDoneData = JSON.parse(readFileSync(file, "utf8"));
  const afterDoneRoom = afterDoneData.rooms.find(r => r.id === httpRoom.id);
  afterDoneRoom.rounds[0].status = "done";
  afterDoneRoom.rounds[0].completedAt = "2026-12-27T09:51:00.000Z";
  afterDoneRoom.rounds[0].replies = [{ seatIndex: 0, seat: seatA, status: "ok", text: "Completed round 2 reply" }];
  writeFileSync(file, JSON.stringify(afterDoneData, null, 2));

  const afterDone = await call("GET", `rooms/${httpRoom.id}/changes`);
  assert.equal(afterDone.status, 200);
  assert.equal(afterDone.generating, false);
  assert.equal(afterDone.needsGenerate, true, "HTTP GET /changes must return needsGenerate: true once round 2 finishes");
  const genRes = await call("POST", `rooms/${httpRoom.id}/changes/generate`, {});
  assert.equal(genRes.status, 200);
  assert.equal(genRes.changes.final, true);
  assert.equal(genRes.changes.sourceRoundId, "r-conf104-running-2");
});

test("Conf106 M1: generateChanges refuses to dispatch extractor while a round is running (direct and HTTP)", async () => {
  let extractCalls = 0;
  const baseHome = mkdtempSync(join(tmpdir(), "conf-changes-conf106-m1-"));
  const file = join(baseHome, "conference-rooms.json");
  const m1Service = createConferenceRoom({
    baseHome,
    capOpts: caps(),
    teams,
    agents: [riffBot],
    runGuest: async ({ seat }) => ({ ok: true, text: `${seat.label} reply` }),
    runExtractor: async () => {
      extractCalls += 1;
      return JSON.stringify({
        cards: [{
          section: "Plan",
          title: `Conf106 extract #${extractCalls}`,
          today: "Baseline",
          change: `Updated change #${extractCalls}.`,
          modelsFor: [seatA.label],
        }],
      });
    },
    sendToAgent: async () => ({ ok: true }),
  });

  // Seed room with initial done round 1 and generated final cards + an owner mark.
  const room = await m1Service.create({ title: "Conf106 Running Round Generate Guard", squad: "efi", lineup });
  await m1Service.round(room.id, { message: "Round 1 pitch" });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(extractCalls, 1, "round 1 should trigger one extraction");
  const round1Changes = m1Service.getChanges(room.id);
  assert.equal(round1Changes.changes.final, true);
  const savedCardId = round1Changes.changes.cards[0].id;
  const savedCardFingerprint = round1Changes.changes.cards[0].fingerprint;
  const savedCardsRev = `${round1Changes.changes.generatedAt ?? ""}|${round1Changes.changes.source ?? ""}|${round1Changes.changes.cards.map(c => c.id).join(",")}`;
  await m1Service.updateChangesMarks(room.id, {
    cardId: savedCardId,
    fingerprint: savedCardFingerprint,
    cardsRevision: savedCardsRev,
    mark: "keep",
  });

  // Advance sourceRevision (add doc) so client observes needsGenerate: true before round 2 starts.
  await m1Service.changeDoc(room.id, {
    input: {
      name: "Late Update.md",
      text: "Extra context arriving just before round 2.",
    },
  });
  const staleBeforeRound2 = m1Service.getChanges(room.id);
  assert.equal(staleBeforeRound2.generating, false);
  assert.equal(staleBeforeRound2.needsGenerate, true, "client should read needsGenerate: true before round 2 starts");

  // Simulate round 2 starting (status: "running") before POST /changes/generate arrives.
  const data = JSON.parse(readFileSync(file, "utf8"));
  const storedRoom = data.rooms.find(r => r.id === room.id);
  const savedMarksBefore = structuredClone(storedRoom.changes.marks);
  const savedCardsBefore = structuredClone(storedRoom.changes.cards);
  storedRoom.rounds.push({
    roundId: "r-conf106-running-2",
    ts: "2026-12-27T10:00:00.000Z",
    owner: "Round 2 racing with generate",
    status: "running",
    replies: [],
  });
  writeFileSync(file, JSON.stringify(data, null, 2));

  // Verify getChanges reports generating: false, needsGenerate: false.
  const whileRunningGet = m1Service.getChanges(room.id);
  assert.equal(whileRunningGet.generating, false);
  assert.equal(whileRunningGet.needsGenerate, false);
  assert.equal(whileRunningGet.changes.final, false);

  // Direct service call while round 2 is running must NOT dispatch extractor or alter saved cards/marks.
  const directRes = await m1Service.generateChanges(room.id);
  assert.equal(extractCalls, 1, "direct generateChanges must call extractor 0 times while round 2 is running");
  assert.equal(directRes.final, false);
  assert.equal(directRes.sourceRevision, whileRunningGet.changes.sourceRevision);

  // HTTP POST /changes/generate while round 2 is running must also NOT dispatch extractor.
  const prevService = service;
  let reqRes;
  try {
    service = m1Service;
    reqRes = await call("POST", `rooms/${room.id}/changes/generate`, {});
  } finally {
    service = prevService;
  }
  assert.equal(reqRes.status, 200);
  assert.equal(reqRes.changes.final, false);
  assert.equal(extractCalls, 1, "HTTP POST /changes/generate must call extractor 0 times while round 2 is running");

  // Saved cards and owner marks must remain completely untouched.
  const midData = JSON.parse(readFileSync(file, "utf8"));
  const midRoom = midData.rooms.find(r => r.id === room.id);
  assert.deepEqual(midRoom.changes.cards, savedCardsBefore);
  assert.deepEqual(midRoom.changes.marks, savedMarksBefore);

  // Finish round 2 -> needsGenerate becomes true and extraction runs exactly once.
  midRoom.rounds.at(-1).status = "done";
  midRoom.rounds.at(-1).completedAt = "2026-12-27T10:01:00.000Z";
  midRoom.rounds.at(-1).replies = [{ seatIndex: 0, seat: seatA, status: "ok", text: "Round 2 done" }];
  writeFileSync(file, JSON.stringify(midData, null, 2));

  const afterDoneGet = m1Service.getChanges(room.id);
  assert.equal(afterDoneGet.generating, false);
  assert.equal(afterDoneGet.needsGenerate, true);

  const afterDoneGen = await m1Service.generateChanges(room.id);
  assert.equal(extractCalls, 2, "extraction must run exactly once after round 2 finishes");
  assert.equal(afterDoneGen.final, true);
  assert.equal(afterDoneGen.sourceRoundId, "r-conf106-running-2");
  assert.equal(afterDoneGen.cards[0].title, "Conf106 extract #2");
});

test("Conf108 M1: round with 0 ok non-empty replies does not advance sourceRevision, re-extract, or wipe marks/notes", async () => {
  let extractCalls = 0;
  let roundMode = "ok";
  let extractorMode = "ok";
  const baseHome = mkdtempSync(join(tmpdir(), "conf-changes-conf108-m1-"));
  const file = join(baseHome, "conference-rooms.json");
  const m1Service = createConferenceRoom({
    baseHome,
    capOpts: caps(),
    teams,
    agents: [riffBot],
    runGuest: async ({ seat }) => {
      if (roundMode === "fail") return { ok: false, error: "provider unavailable" };
      if (roundMode === "blank") return { ok: true, text: "   \n\t  " };
      return { ok: true, text: `${seat.label} round 1 contribution` };
    },
    runExtractor: async () => {
      extractCalls += 1;
      if (extractorMode === "fail") return { ok: false, error: "extractor offline" };
      return JSON.stringify({
        cards: [{
          section: "Plan",
          title: `Conf108 extract #${extractCalls}`,
          today: "Baseline",
          change: `Updated change #${extractCalls}.`,
          modelsFor: [seatA.label],
        }],
      });
    },
    sendToAgent: async () => ({ ok: true }),
  });

  // Empty-room check: a done round with only whitespace-only "ok" replies has no contributing round and no extractable content.
  const emptyCheckRoom = {
    title: "Empty blank-ok room",
    lineup,
    slate: "",
    docs: [],
    rounds: [{
      roundId: "r-blank-only",
      status: "done",
      completedAt: "2026-12-27T10:00:00.000Z",
      replies: [
        { seatIndex: 0, seat: seatA, status: "ok", text: "   " },
        { seatIndex: 1, seat: seatB, status: "error", error: "boom" },
      ],
    }],
  };
  assert.equal(isContributingReply(emptyCheckRoom.rounds[0].replies[0]), false);
  assert.equal(latestCompletedRound(emptyCheckRoom), null);
  assert.equal(hasStructuredSourceContent(emptyCheckRoom), false);

  // Round 1 succeeds and produces final cards + saved Keep mark + card note + room note.
  const room = await m1Service.create({ title: "Conf108 Non-Contributing Round", squad: "efi", lineup });
  await m1Service.round(room.id, { message: "Round 1 pitch" });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(extractCalls, 1, "round 1 should trigger one extraction");

  const r1State = m1Service.getChanges(room.id);
  assert.equal(r1State.changes.final, true);
  assert.notEqual(r1State.needsGenerate, true);
  const r1RoundId = r1State.changes.sourceRoundId;
  const r1Revision = r1State.changes.sourceRevision;
  const r1Card = r1State.changes.cards[0];
  const r1CardsRev = revOf(r1State.changes);

  await m1Service.updateChangesMarks(room.id, {
    cardId: r1Card.id,
    fingerprint: r1Card.fingerprint,
    cardsRevision: r1CardsRev,
    mark: "keep",
    note: "Preserve this card note",
  });
  await m1Service.updateChangesMarks(room.id, {
    cardsRevision: r1CardsRev,
    roomNote: "Preserve this room note",
  });

  const beforeR2Data = JSON.parse(readFileSync(file, "utf8")).rooms.find(r => r.id === room.id);
  const savedCardsBefore = structuredClone(beforeR2Data.changes.cards);
  const savedMarksBefore = structuredClone(beforeR2Data.changes.marks);
  assert.equal(savedMarksBefore.cards[r1Card.id].mark, "keep");
  assert.equal(savedMarksBefore.cards[r1Card.id].note, "Preserve this card note");
  assert.equal(savedMarksBefore.roomNote, "Preserve this room note");

  // Round 2 finishes (status: "error") with every seat failing (0 "ok" replies, Slate unchanged).
  roundMode = "fail";
  const r2Result = await m1Service.round(room.id, { message: "Round 2 all seats fail" });
  assert.equal(r2Result.round.status, "error");
  assert.equal(r2Result.round.replies.filter(isContributingReply).length, 0);
  await new Promise(resolve => setTimeout(resolve, 100));

  assert.equal(extractCalls, 1, "all-failed round 2 must NOT auto-trigger extraction");
  const afterR2 = m1Service.getChanges(room.id);
  assert.equal(afterR2.changes.sourceRoundId, r1RoundId, "latestCompletedRound must still point to round 1");
  assert.equal(afterR2.changes.sourceRevision, r1Revision, "roomSourceRevision must be unchanged");
  assert.equal(Boolean(afterR2.needsGenerate), false, "getChanges must not request regeneration");
  assert.equal(afterR2.changes.final, true);

  const afterR2Stored = JSON.parse(readFileSync(file, "utf8")).rooms.find(r => r.id === room.id);
  assert.equal(latestCompletedRound(afterR2Stored)?.roundId, r1RoundId);
  assert.deepEqual(afterR2Stored.changes.cards, savedCardsBefore);
  assert.deepEqual(afterR2Stored.changes.marks, savedMarksBefore);
  assert.equal(afterR2Stored.changesHistory ?? undefined, undefined, "changesHistory must remain empty");

  // Calling generateChanges when extractor fails on the unchanged revision still preserves active marks/notes.
  extractorMode = "fail";
  await m1Service.generateChanges(room.id);
  const afterFallbackStored = JSON.parse(readFileSync(file, "utf8")).rooms.find(r => r.id === room.id);
  assert.deepEqual(afterFallbackStored.changes.cards, savedCardsBefore);
  assert.deepEqual(afterFallbackStored.changes.marks, savedMarksBefore);
  assert.equal(afterFallbackStored.changesHistory ?? undefined, undefined);

  // Round 3 finishes (status: "error") with only whitespace-only "ok" replies -> still no revision shift or extraction.
  roundMode = "blank";
  extractorMode = "ok";
  const callsBeforeR3 = extractCalls;
  const r3Result = await m1Service.round(room.id, { message: "Round 3 blank ok replies" });
  assert.equal(r3Result.round.status, "error");
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(extractCalls, callsBeforeR3, "blank-ok round 3 must NOT auto-trigger extraction");
  const afterR3 = m1Service.getChanges(room.id);
  assert.equal(afterR3.changes.sourceRoundId, r1RoundId);
  assert.equal(afterR3.changes.sourceRevision, r1Revision);
  assert.equal(Boolean(afterR3.needsGenerate), false);
  const afterR3Stored = JSON.parse(readFileSync(file, "utf8")).rooms.find(r => r.id === room.id);
  assert.deepEqual(afterR3Stored.changes.marks, savedMarksBefore);
  assert.equal(afterR3Stored.changesHistory ?? undefined, undefined);

  // Terminal status "error" with zero ok replies also keeps round 1 and sourceRevision intact.
  const errData = JSON.parse(readFileSync(file, "utf8"));
  const errRoom = errData.rooms.find(r => r.id === room.id);
  errRoom.rounds.push({
    roundId: "r-conf108-err-4",
    ts: "2026-12-27T10:15:00.000Z",
    completedAt: "2026-12-27T10:16:00.000Z",
    owner: "Round 4 error status",
    status: "error",
    replies: [{ seatIndex: 0, seat: seatA, status: "error", error: "timeout" }],
  });
  writeFileSync(file, JSON.stringify(errData, null, 2));
  const afterErr = m1Service.getChanges(room.id);
  assert.equal(afterErr.changes.sourceRoundId, r1RoundId);
  assert.equal(afterErr.changes.sourceRevision, r1Revision);
  assert.equal(Boolean(afterErr.needsGenerate), false);
});

test("Conf110 M1: explicit sourceRoundId null from saved Slate after all-failed first round stays final and allows PATCH marks", async () => {
  let extractCalls = 0;
  const baseHome = mkdtempSync(join(tmpdir(), "conf-changes-conf110-m1-"));
  const file = join(baseHome, "conference-rooms.json");
  const m1Service = createConferenceRoom({
    baseHome,
    capOpts: caps(),
    teams,
    agents: [riffBot],
    runGuest: async () => ({ ok: false, error: "provider unavailable" }),
    runExtractor: async () => {
      extractCalls += 1;
      return JSON.stringify({
        cards: [{
          section: "Plan",
          title: `Conf110 Slate card #${extractCalls}`,
          today: "Blank room",
          change: "Keep saved Slate card.",
          modelsFor: [],
        }],
      });
    },
    sendToAgent: async () => ({ ok: true }),
  });

  const m1Middleware = createVibesquadMiddleware(process.env.VIBESQUAD_HOME, {
    conferenceRoom: m1Service,
    verifyAgent: async ({ id }) => ({ id, team: "efi", role: "lead" }),
  });
  const m1Srv = http.createServer((req, res) => m1Middleware(req, res, () => { res.writeHead(404).end(); }));
  await new Promise(resolve => m1Srv.listen(0, "127.0.0.1", resolve));
  const m1Call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${m1Srv.address().port}/__vibesquad/conference/${path}`, {
      method,
      headers: { ...ownerHeaders, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, ...(await res.json()) };
  };

  try {
    const room = await m1Service.create({ title: "Conf110 M1", squad: "efi", lineup });
    const r1 = await m1Service.round(room.id, { message: "All seats fail" });
    assert.equal(r1.round.status, "error");
    assert.equal(r1.round.replies.filter(isContributingReply).length, 0);
    assert.equal(extractCalls, 0);

    // Save a Slate after the all-failed first round and generate final cards (sourceRoundId: null).
    await m1Service.patch(room.id, { slate: "## Plan\n- Ship the saved Slate card" });
    const generated = await m1Service.generateChanges(room.id);
    assert.equal(extractCalls, 1);
    assert.equal(generated.sourceRoundId, null);
    assert.equal(generated.roundId, r1.round.roundId, "legacy roundId still points to the failed round");
    assert.equal(generated.final, true);

    const getRes = await m1Call("GET", `rooms/${room.id}/changes`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.changes.sourceRoundId, null);
    assert.equal(getRes.changes.final, true);
    assert.ok(!getRes.needsGenerate, "GET /changes must not request regeneration when sourceRoundId is explicitly null");

    const card = getRes.changes.cards[0];
    const cardsRevision = revOf(getRes.changes);
    const patchRes = await m1Call("PATCH", `rooms/${room.id}/changes/marks`, {
      cardId: card.id,
      fingerprint: card.fingerprint,
      cardsRevision,
      mark: "keep",
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.marks.cards[card.id].mark, "keep");

    const storedRoom = JSON.parse(readFileSync(file, "utf8")).rooms.find(r => r.id === room.id);
    assert.equal(storedRoom.changes.sourceRoundId, null);
    assert.equal(storedRoom.changes.marks.cards[card.id].mark, "keep");
  } finally {
    await new Promise(resolve => m1Srv.close(resolve));
  }
});

test("Conf110 M2: failed retryFinalizer rewriting completedAt does not change sourceRevision, re-extract, or archive marks; successful retryFinalizer does", async () => {
  let extractCalls = 0;
  let guestCalls = 0;
  let finalizerMode = "fail";
  const baseHome = mkdtempSync(join(tmpdir(), "conf-changes-conf110-m2-"));
  const file = join(baseHome, "conference-rooms.json");
  const m2Service = createConferenceRoom({
    baseHome,
    capOpts: caps(),
    teams,
    agents: [riffBot],
    runGuest: async ({ seat }) => {
      guestCalls += 1;
      if (guestCalls >= 2) {
        if (finalizerMode === "fail") return { ok: false, error: "finalizer down" };
        return { ok: true, text: `${seat.label} retried finalizer reply` };
      }
      return { ok: true, text: `${seat.label} round 1 contribution` };
    },
    runExtractor: async () => {
      extractCalls += 1;
      return JSON.stringify({
        cards: [{
          section: "Plan",
          title: `Conf110 M2 extract #${extractCalls}`,
          today: "Baseline",
          change: `Updated change #${extractCalls}.`,
          modelsFor: [seatA.label],
        }],
      });
    },
    sendToAgent: async () => ({ ok: true }),
  });

  const room = await m2Service.create({ title: "Conf110 M2", squad: "efi", lineup });
  const r1 = await m2Service.round(room.id, { message: "Seat 1 succeeds, finalizer fails" });
  assert.equal(r1.round.replies[0].status, "ok");
  assert.equal(r1.round.replies[1].status, "error");
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(extractCalls, 1, "round 1 should trigger one extraction");

  const r1State = m2Service.getChanges(room.id);
  assert.equal(r1State.changes.final, true);
  const r1Revision = r1State.changes.sourceRevision;
  const r1Card = r1State.changes.cards[0];
  const r1CardsRev = revOf(r1State.changes);
  const r1CompletedAtBefore = JSON.parse(readFileSync(file, "utf8")).rooms.find(r => r.id === room.id).rounds[0].completedAt;

  await m2Service.updateChangesMarks(room.id, {
    cardId: r1Card.id,
    fingerprint: r1Card.fingerprint,
    cardsRevision: r1CardsRev,
    mark: "keep",
    note: "Keep across failed retry",
  });
  await m2Service.updateChangesMarks(room.id, {
    cardsRevision: r1CardsRev,
    roomNote: "Room note across failed retry",
  });
  const savedMarksBefore = structuredClone(
    JSON.parse(readFileSync(file, "utf8")).rooms.find(r => r.id === room.id).changes.marks,
  );

  // Wait so retryFinalizer writes a strictly later completedAt timestamp.
  await new Promise(resolve => setTimeout(resolve, 25));
  await m2Service.retryFinalizer(room.id);
  await new Promise(resolve => setTimeout(resolve, 100));

  const afterFailedRetryStored = JSON.parse(readFileSync(file, "utf8")).rooms.find(r => r.id === room.id);
  assert.notEqual(
    afterFailedRetryStored.rounds[0].completedAt,
    r1CompletedAtBefore,
    "failed retryFinalizer must have rewritten completedAt",
  );
  const afterFailedRetry = m2Service.getChanges(room.id);
  assert.equal(afterFailedRetry.changes.sourceRevision, r1Revision, "sourceRevision must ignore completedAt");
  assert.equal(afterFailedRetry.changes.final, true);
  assert.ok(!afterFailedRetry.needsGenerate);
  assert.equal(extractCalls, 1, "failed retryFinalizer must NOT trigger re-extraction");
  assert.deepEqual(afterFailedRetryStored.changes.marks, savedMarksBefore);
  assert.equal(afterFailedRetryStored.changesHistory ?? undefined, undefined, "changesHistory must remain empty");

  // When retryFinalizer succeeds with a new ok reply, sourceRevision advances and extraction runs once.
  finalizerMode = "ok";
  await m2Service.retryFinalizer(room.id);
  await new Promise(resolve => setTimeout(resolve, 100));

  assert.equal(extractCalls, 2, "successful retryFinalizer must trigger extraction once");
  const afterOkRetry = m2Service.getChanges(room.id);
  assert.notEqual(afterOkRetry.changes.sourceRevision, r1Revision, "new ok reply must change sourceRevision");
  assert.equal(afterOkRetry.changes.final, true);
  assert.equal(afterOkRetry.changes.cards[0].title, "Conf110 M2 extract #2");
});

test("Conf112 M1: removing a seat mid-extraction changes roomSourceRevision via effectiveSeatLegendKey and discards stale attribution", async () => {
  assert.notEqual(
    friendlyModelName(seatA.label || seatA.model),
    friendlyModelName(seatB.label || seatB.model),
    "test requires two distinct model names",
  );
  const nameA = friendlyModelName(seatA.label || seatA.model);
  const nameB = friendlyModelName(seatB.label || seatB.model);

  const room = await service.create({
    title: "Lineup Legend Race",
    squad: "efi",
    lineup: [seatA, seatB],
    slate: "## Plan\n- Ship the compact header",
  });

  // Confirm helper outputs match the packet header inputs.
  const initialStored = stored().find(r => r.id === room.id);
  assert.equal(effectiveRoomTitle(initialStored), "Lineup Legend Race");
  const legendBefore = effectiveSeatLegendKey(initialStored);
  const packetBefore = buildChangesPacket(initialStored);
  assert.match(packetBefore, new RegExp(`- Seat 1 = ${nameA}`));
  assert.match(packetBefore, new RegExp(`- Seat 2 = ${nameB}`));

  // Confirm image key tracks name changes and roomSourceRevision tracks title edits.
  assert.notEqual(
    effectiveRoomImagesKey({ pendingImages: [{ id: "img-1", name: "before.png" }], rounds: [] }),
    effectiveRoomImagesKey({ pendingImages: [{ id: "img-1", name: "after.png" }], rounds: [] }),
  );
  assert.equal(
    effectiveRoomImagesKey({ pendingImages: [{ id: "img-1", name: "same.png" }], rounds: [] }),
    effectiveRoomImagesKey({ pendingImages: [], rounds: [{ images: [{ id: "img-1", name: "same.png" }] }] }),
  );

  let extractCount = 0;
  let releaseFirst;
  const firstStarted = new Promise(resolve => {
    opts.runExtractor = async ({ prompt }) => {
      extractCount += 1;
      if (extractCount === 1) {
        assert.match(prompt, new RegExp(`- Seat 1 = ${nameA}`));
        resolve();
        await new Promise(r => { releaseFirst = r; });
        return JSON.stringify({
          cards: [{
            section: "Header",
            title: "Stale Sonnet attribution card",
            today: "Not stated",
            todayQuote: "",
            change: `Use compact header (${nameA} proposal).`,
            modelsFor: [nameA],
          }],
        });
      }
      assert.match(prompt, new RegExp(`- Seat 1 = ${nameB}`));
      assert.doesNotMatch(prompt, new RegExp(`- Seat 1 = ${nameA}`));
      return JSON.stringify({
        cards: [{
          section: "Header",
          title: "Fresh Sol card",
          today: "Not stated",
          todayQuote: "",
          change: `Use compact header (${nameB} proposal).`,
          modelsFor: [nameB],
        }],
      });
    };
  });
  service = createConferenceRoom(opts);

  const revBefore = service.getChanges(room.id).changes.sourceRevision;
  const genPromise = call("POST", `rooms/${room.id}/changes/generate`);
  await firstStarted;

  // Remove Seat 1 (Sonnet) while extraction is still in flight -> Seat 1 becomes Sol.
  const patchRes = await call("PATCH", `rooms/${room.id}`, { lineup: [seatB] });
  assert.equal(patchRes.status, 200);
  const updatedStored = stored().find(r => r.id === room.id);
  const legendAfter = effectiveSeatLegendKey(updatedStored);
  assert.notEqual(legendAfter, legendBefore, "effectiveSeatLegendKey must change when Seat 1 is removed");
  assert.match(buildChangesPacket(updatedStored), new RegExp(`- Seat 1 = ${nameB}`));
  assert.doesNotMatch(buildChangesPacket(updatedStored), new RegExp(`- Seat 1 = ${nameA}`));

  const revAfterRemove = service.getChanges(room.id).changes.sourceRevision;
  assert.notEqual(revAfterRemove, revBefore, "roomSourceRevision must change when lineup changes");

  // Resolve the old extraction -> MUST be discarded as stale (NOT final: true with stale Sonnet attribution).
  releaseFirst();
  const staleRes = await genPromise;
  assert.equal(staleRes.status, 200);
  assert.equal(staleRes.changes.final, false);
  assert.doesNotMatch(JSON.stringify(staleRes.changes), /Stale Sonnet attribution card/);

  const afterGet = await call("GET", `rooms/${room.id}/changes`);
  assert.equal(afterGet.status, 200);
  assert.equal(afterGet.changes.final, false);
  assert.equal(afterGet.needsGenerate, true);
  assert.doesNotMatch(JSON.stringify(afterGet.changes), /Stale Sonnet attribution card/);
  assert.equal(stored().find(r => r.id === room.id).changes, undefined);

  // Fresh extraction against the new lineup succeeds with final: true.
  const freshRes = await call("POST", `rooms/${room.id}/changes/generate`);
  assert.equal(freshRes.status, 200);
  assert.equal(freshRes.changes.final, true);
  assert.equal(freshRes.changes.source, "model");
  assert.equal(freshRes.changes.sourceRevision, revAfterRemove);
  assert.equal(freshRes.changes.cards[0].title, "Fresh Sol card");
  assert.deepEqual(freshRes.changes.cards[0].modelsFor, [nameB]);

  // Title changes also invalidate sourceRevision (since Room title is in the extractor packet).
  const titlePatch = await call("PATCH", `rooms/${room.id}`, { title: "Renamed Lineup Legend Race" });
  assert.equal(titlePatch.status, 200);
  const afterTitleGet = await call("GET", `rooms/${room.id}/changes`);
  assert.notEqual(afterTitleGet.changes.sourceRevision, revAfterRemove);
  assert.equal(afterTitleGet.changes.final, false);
  assert.equal(afterTitleGet.needsGenerate, true);
});

test("Conf114 M1: Slate Markdown indentation and doc name/text colon-prefix moves change roomSourceRevision and trigger regeneration", async () => {
  let extractCalls = 0;
  opts.runExtractor = async () => {
    extractCalls += 1;
    return JSON.stringify({
      cards: [{
        section: "Plan",
        title: `Conf114 M1 extract #${extractCalls}`,
        today: "Not stated",
        todayQuote: "",
        change: "Keep exact formatting boundaries",
        modelsFor: [friendlyModelName(seatA.label || seatA.model)],
      }],
    });
  };
  service = createConferenceRoom(opts);

  // Part A: Adding leading Markdown indentation to Slate (trimmed by old hashSlate) must advance v2 revision.
  const slateRoom = await service.create({
    title: "Conf114 M1 Slate Indent",
    squad: "efi",
    lineup,
    slate: "- item",
  });
  const sGen1 = await call("POST", `rooms/${slateRoom.id}/changes/generate`);
  assert.equal(sGen1.status, 200);
  assert.equal(sGen1.changes.final, true);
  assert.match(sGen1.changes.sourceRevision, /^v2:[0-9a-f]{24}$/);
  const slateRev1 = sGen1.changes.sourceRevision;

  const indentPatch = await call("PATCH", `rooms/${slateRoom.id}`, { slate: "    - item" });
  assert.equal(indentPatch.status, 200);
  const afterIndent = await call("GET", `rooms/${slateRoom.id}/changes`);
  assert.equal(afterIndent.status, 200);
  assert.match(afterIndent.changes.sourceRevision, /^v2:[0-9a-f]{24}$/);
  assert.notEqual(afterIndent.changes.sourceRevision, slateRev1, "leading Markdown indentation must change sourceRevision");
  assert.equal(afterIndent.changes.final, false);
  assert.equal(afterIndent.needsGenerate, true);

  // Part B: Moving a colon-delimited prefix between doc.text and doc.name must advance v2 revision.
  const docRoom = await service.create({
    title: "Conf114 M1 Doc Delimiter",
    squad: "efi",
    lineup,
    slate: "",
  });
  const addedDoc = await service.changeDoc(docRoom.id, { input: { name: "a", text: "b:c", enabled: true } });
  const docId = addedDoc.doc.id;

  const dGen1 = await call("POST", `rooms/${docRoom.id}/changes/generate`);
  assert.equal(dGen1.status, 200);
  assert.equal(dGen1.changes.final, true);
  assert.match(dGen1.changes.sourceRevision, /^v2:[0-9a-f]{24}$/);
  const docRev1 = dGen1.changes.sourceRevision;

  await service.changeDoc(docRoom.id, { docId, input: { name: "a:b", text: "c", enabled: true } });
  const afterDocMove = await call("GET", `rooms/${docRoom.id}/changes`);
  assert.equal(afterDocMove.status, 200);
  assert.match(afterDocMove.changes.sourceRevision, /^v2:[0-9a-f]{24}$/);
  assert.notEqual(afterDocMove.changes.sourceRevision, docRev1, "moving a colon-delimited prefix from doc text to name must change sourceRevision");
  assert.equal(afterDocMove.changes.final, false);
  assert.equal(afterDocMove.needsGenerate, true);
});

test("Conf114 M2: unchanged rooms persisted with 5-part or 6-part legacy sourceRevision preserve marks and roomNote without regenerating", async () => {
  const legacyHash = value => createHash("sha256").update(String(value ?? "").trim()).digest("hex").slice(0, 12);
  const computeLegacyRevisions = room => {
    const latest = latestCompletedRound(room);
    const slateHash = legacyHash(room?.slate ?? "");
    const activeDocs = (Array.isArray(room?.docs) ? room.docs : [])
      .filter(d => d && d.enabled !== false && typeof d.text === "string" && d.text.trim())
      .map(d => `${d.id ?? ""}:${d.name ?? ""}:${d.text}`)
      .join("\0");
    const docsHash = legacyHash(activeDocs);
    const imageIdSet = new Set();
    for (const img of Array.isArray(room?.pendingImages) ? room.pendingImages : []) {
      if (typeof img?.id === "string" && img.id.trim()) imageIdSet.add(img.id.trim());
    }
    for (const r of Array.isArray(room?.rounds) ? room.rounds : []) {
      for (const img of Array.isArray(r?.images) ? r.images : []) {
        if (typeof img?.id === "string" && img.id.trim()) imageIdSet.add(img.id.trim());
      }
    }
    const attach5 = legacyHash(`images:${Array.from(imageIdSet).sort().join(",")}`);
    const attach6 = legacyHash(`images:${effectiveRoomImagesKey(room)}`);
    const metaHash = legacyHash(`${effectiveRoomTitle(room)}\0${effectiveSeatLegendKey(room)}`);
    if (!latest) {
      return {
        fivePart: `none::${slateHash}:${docsHash}:${attach5}`,
        sixPart: `none::${slateHash}:${docsHash}:${attach6}:${metaHash}`,
      };
    }
    const repliesHash = legacyHash(
      latest.replies
        .filter(isContributingReply)
        .map(r => `${r.seatIndex ?? ""}:${r.seat?.label ?? ""}:${r.seat?.model ?? ""}:${r.text.trim()}`)
        .join("\0"),
    );
    const roundPart = latest.roundId || "round";
    return {
      fivePart: `${roundPart}:${repliesHash}:${slateHash}:${docsHash}:${attach5}`,
      sixPart: `${roundPart}:${repliesHash}:${slateHash}:${docsHash}:${attach6}:${metaHash}`,
    };
  };

  for (const format of ["fivePart", "sixPart"]) {
    let extractCalls = 0;
    opts.baseHome = mkdtempSync(join(tmpdir(), `conf114-m2-${format}-`));
    opts.runExtractor = async () => {
      extractCalls += 1;
      return JSON.stringify({
        cards: [{
          section: "UI",
          title: `Conf114 M2 ${format} card #${extractCalls}`,
          today: "Not stated",
          todayQuote: "",
          change: "Keep saved marks intact across revision format upgrades",
          modelsFor: [friendlyModelName(seatA.label || seatA.model)],
        }],
      });
    };
    service = createConferenceRoom(opts);

    const room = await service.create({
      title: `Conf114 M2 ${format}`,
      squad: "efi",
      lineup,
      slate: "## Plan\n- Preserve legacy saved marks",
    });
    await service.changeDoc(room.id, { input: { name: "notes.md", text: "Existing notes", enabled: true } });

    const gen1 = await call("POST", `rooms/${room.id}/changes/generate`);
    assert.equal(gen1.status, 200);
    assert.equal(gen1.changes.final, true);
    assert.equal(extractCalls, 1);
    const card = gen1.changes.cards[0];

    const mark1 = await call("PATCH", `rooms/${room.id}/changes/marks`, {
      cardsRevision: revOf(gen1.changes),
      cardId: card.id,
      fingerprint: card.fingerprint,
      mark: "keep",
      roomNote: `Saved note (${format})`,
    });
    assert.equal(mark1.status, 200);

    // Rewrite persisted sourceRevision to the previous 5-part or 6-part format.
    const roomsFile = join(opts.baseHome, "conference-rooms.json");
    const disk = JSON.parse(readFileSync(roomsFile, "utf8"));
    const targetRoom = disk.rooms.find(r => r.id === room.id);
    const legacyRev = computeLegacyRevisions(targetRoom)[format];
    assert.ok(!legacyRev.startsWith("v2:"), `${format} must be a legacy format`);
    targetRoom.changes.sourceRevision = legacyRev;
    writeFileSync(roomsFile, JSON.stringify(disk, null, 2));

    // Reload service and verify unchanged room stays final with marks/note preserved and 0 regenerations.
    extractCalls = 0;
    service = createConferenceRoom(opts);

    const getRes = await call("GET", `rooms/${room.id}/changes`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.changes.final, true, `${format} unchanged room must stay final`);
    assert.ok(!getRes.needsGenerate, `${format} unchanged room must not request regeneration`);
    assert.equal(getRes.changes.sourceRevision, gen1.changes.sourceRevision);
    assert.equal(getRes.changes.marks.cards[card.id]?.mark, "keep");
    assert.equal(getRes.changes.marks.roomNote, `Saved note (${format})`);
    assert.equal(stored().find(r => r.id === room.id).changesHistory, undefined);
    assert.equal(extractCalls, 0);

    // PATCH /changes/marks succeeds against the unchanged legacy-revision room.
    const patchMarks = await call("PATCH", `rooms/${room.id}/changes/marks`, {
      cardsRevision: revOf(getRes.changes),
      roomNote: `Updated note (${format})`,
    });
    assert.equal(patchMarks.status, 200);
    assert.equal(patchMarks.marks.cards[card.id]?.mark, "keep");
    assert.equal(patchMarks.marks.roomNote, `Updated note (${format})`);
    assert.equal(extractCalls, 0);

    // Editing the room's Slate invalidates the legacy revision and regenerates cleanly to v2:...
    const editRes = await call("PATCH", `rooms/${room.id}`, { slate: "## Plan\n- Actually edited Slate" });
    assert.equal(editRes.status, 200);

    const afterEditGet = await call("GET", `rooms/${room.id}/changes`);
    assert.equal(afterEditGet.status, 200);
    assert.equal(afterEditGet.changes.final, false);
    assert.equal(afterEditGet.needsGenerate, true);
    assert.match(afterEditGet.changes.sourceRevision, /^v2:[0-9a-f]{24}$/);

    const gen2 = await call("POST", `rooms/${room.id}/changes/generate`);
    assert.equal(gen2.status, 200);
    assert.equal(gen2.changes.final, true);
    assert.match(gen2.changes.sourceRevision, /^v2:[0-9a-f]{24}$/);
    assert.equal(extractCalls, 1);
    const afterDisk = stored().find(r => r.id === room.id);
    assert.equal(afterDisk.changesHistory?.length, 1);
    assert.equal(afterDisk.changesHistory[0].sourceRevision, gen1.changes.sourceRevision);
    assert.equal(afterDisk.changesHistory[0].marks.cards[card.id]?.mark, "keep");
    assert.equal(afterDisk.changesHistory[0].marks.roomNote, `Updated note (${format})`);
  }
});

test("Conf116 M1: upgrading valid legacy sourceRevision before mutation catches title rename (5-part) and Slate indent (6-part)", async () => {
  const legacyHash = value => createHash("sha256").update(String(value ?? "").trim()).digest("hex").slice(0, 12);
  const computeLegacyRevisions = room => {
    const latest = latestCompletedRound(room);
    const slateHash = legacyHash(room?.slate ?? "");
    const activeDocs = (Array.isArray(room?.docs) ? room.docs : [])
      .filter(d => d && d.enabled !== false && typeof d.text === "string" && d.text.trim())
      .map(d => `${d.id ?? ""}:${d.name ?? ""}:${d.text}`)
      .join("\0");
    const docsHash = legacyHash(activeDocs);
    const imageIdSet = new Set();
    for (const img of Array.isArray(room?.pendingImages) ? room.pendingImages : []) {
      if (typeof img?.id === "string" && img.id.trim()) imageIdSet.add(img.id.trim());
    }
    for (const r of Array.isArray(room?.rounds) ? room.rounds : []) {
      for (const img of Array.isArray(r?.images) ? r.images : []) {
        if (typeof img?.id === "string" && img.id.trim()) imageIdSet.add(img.id.trim());
      }
    }
    const attach5 = legacyHash(`images:${Array.from(imageIdSet).sort().join(",")}`);
    const attach6 = legacyHash(`images:${effectiveRoomImagesKey(room)}`);
    const metaHash = legacyHash(`${effectiveRoomTitle(room)}\0${effectiveSeatLegendKey(room)}`);
    if (!latest) {
      return {
        fivePart: `none::${slateHash}:${docsHash}:${attach5}`,
        sixPart: `none::${slateHash}:${docsHash}:${attach6}:${metaHash}`,
      };
    }
    const repliesHash = legacyHash(
      latest.replies
        .filter(isContributingReply)
        .map(r => `${r.seatIndex ?? ""}:${r.seat?.label ?? ""}:${r.seat?.model ?? ""}:${r.text.trim()}`)
        .join("\0"),
    );
    const roundPart = latest.roundId || "round";
    return {
      fivePart: `${roundPart}:${repliesHash}:${slateHash}:${docsHash}:${attach5}`,
      sixPart: `${roundPart}:${repliesHash}:${slateHash}:${docsHash}:${attach6}:${metaHash}`,
    };
  };

  const setupLegacyRoom = async ({ label, title, slate, format }) => {
    let extractCalls = 0;
    opts.baseHome = mkdtempSync(join(tmpdir(), `conf116-m1-${label}-`));
    opts.runExtractor = async () => {
      extractCalls += 1;
      return JSON.stringify({
        cards: [{
          section: "Plan",
          title: `Conf116 M1 ${label} card #${extractCalls}`,
          today: "Not stated",
          todayQuote: "",
          change: "Keep sourceRevision pinned before edits",
          modelsFor: [friendlyModelName(seatA.label || seatA.model)],
        }],
      });
    };
    service = createConferenceRoom(opts);
    const room = await service.create({ title, squad: "efi", lineup, slate });
    const gen = await call("POST", `rooms/${room.id}/changes/generate`);
    assert.equal(gen.status, 200);
    assert.equal(gen.changes.final, true);
    const preEditV2 = gen.changes.sourceRevision;
    assert.match(preEditV2, /^v2:[0-9a-f]{24}$/);
    const card = gen.changes.cards[0];
    const oldCardsRev = revOf(gen.changes);

    const mark = await call("PATCH", `rooms/${room.id}/changes/marks`, {
      cardsRevision: oldCardsRev,
      cardId: card.id,
      fingerprint: card.fingerprint,
      mark: "keep",
      note: `Card note (${label})`,
      roomNote: `Room note (${label})`,
    });
    assert.equal(mark.status, 200);

    // Rewrite persisted sourceRevision to the legacy format and reload a fresh service instance.
    const roomsFile = join(opts.baseHome, "conference-rooms.json");
    const disk = JSON.parse(readFileSync(roomsFile, "utf8"));
    const targetRoom = disk.rooms.find(r => r.id === room.id);
    const legacyRev = computeLegacyRevisions(targetRoom)[format];
    assert.ok(!legacyRev.startsWith("v2:"));
    targetRoom.changes.sourceRevision = legacyRev;
    writeFileSync(roomsFile, JSON.stringify(disk, null, 2));

    extractCalls = 0;
    service = createConferenceRoom(opts);
    return { room, card, oldCardsRev, preEditV2, legacyRev, roomsFile, getExtractCalls: () => extractCalls };
  };

  // 1) 5-part legacy fixture -> rename room FIRST (no prior GET /changes) -> invalidated, 409 on marks.
  {
    const fx = await setupLegacyRoom({ label: "rename-5part", title: "Original Title", slate: "## Plan\n- Keep", format: "fivePart" });
    const patchRes = await call("PATCH", `rooms/${fx.room.id}`, { title: "Renamed Title" });
    assert.equal(patchRes.status, 200);

    const afterDisk = JSON.parse(readFileSync(fx.roomsFile, "utf8")).rooms.find(r => r.id === fx.room.id);
    assert.equal(afterDisk.changes.sourceRevision, fx.preEditV2, "rename must pin pre-edit v2 sourceRevision before mutating title");

    const getRes = await call("GET", `rooms/${fx.room.id}/changes`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.changes.final, false);
    assert.equal(getRes.needsGenerate, true);
    assert.match(getRes.changes.sourceRevision, /^v2:[0-9a-f]{24}$/);
    assert.notEqual(getRes.changes.sourceRevision, fx.preEditV2);

    const markRes = await call("PATCH", `rooms/${fx.room.id}/changes/marks`, {
      cardsRevision: fx.oldCardsRev,
      cardId: fx.card.id,
      fingerprint: fx.card.fingerprint,
      mark: "cut",
    });
    assert.equal(markRes.status, 409);
  }

  // 2) 6-part legacy fixture -> add leading Markdown indentation to Slate FIRST (no prior GET /changes) -> invalidated, 409 on marks.
  {
    const fx = await setupLegacyRoom({ label: "indent-6part", title: "Indent Room", slate: "- item", format: "sixPart" });
    const patchRes = await call("PATCH", `rooms/${fx.room.id}`, { slate: "    - item" });
    assert.equal(patchRes.status, 200);

    const afterDisk = JSON.parse(readFileSync(fx.roomsFile, "utf8")).rooms.find(r => r.id === fx.room.id);
    assert.equal(afterDisk.changes.sourceRevision, fx.preEditV2, "slate edit must pin pre-edit v2 sourceRevision before mutating slate");

    const getRes = await call("GET", `rooms/${fx.room.id}/changes`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.changes.final, false);
    assert.equal(getRes.needsGenerate, true);
    assert.match(getRes.changes.sourceRevision, /^v2:[0-9a-f]{24}$/);
    assert.notEqual(getRes.changes.sourceRevision, fx.preEditV2);

    const markRes = await call("PATCH", `rooms/${fx.room.id}/changes/marks`, {
      cardsRevision: fx.oldCardsRev,
      cardId: fx.card.id,
      fingerprint: fx.card.fingerprint,
      mark: "cut",
    });
    assert.equal(markRes.status, 409);
  }

  // 3) Unchanged 5-part and 6-part legacy fixtures -> stay final: true, upgrade to exact pre-edit v2 hash, preserve marks/notes, accept marks PATCH 200.
  for (const format of ["fivePart", "sixPart"]) {
    const fx = await setupLegacyRoom({ label: `unchanged-${format}`, title: `Unchanged ${format}`, slate: "- item", format });
    const getRes = await call("GET", `rooms/${fx.room.id}/changes`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.changes.final, true);
    assert.ok(!getRes.needsGenerate);
    assert.equal(getRes.changes.sourceRevision, fx.preEditV2);
    assert.equal(getRes.changes.marks.cards[fx.card.id]?.mark, "keep");
    assert.equal(getRes.changes.marks.cards[fx.card.id]?.note, `Card note (unchanged-${format})`);
    assert.equal(getRes.changes.marks.roomNote, `Room note (unchanged-${format})`);
    assert.equal(fx.getExtractCalls(), 0);
    assert.equal(stored().find(r => r.id === fx.room.id).changesHistory, undefined);

    const markRes = await call("PATCH", `rooms/${fx.room.id}/changes/marks`, {
      cardsRevision: revOf(getRes.changes),
      roomNote: `Still editable (${format})`,
    });
    assert.equal(markRes.status, 200);
    assert.equal(markRes.changes.sourceRevision, fx.preEditV2);
    assert.equal(markRes.marks.cards[fx.card.id]?.mark, "keep");
    assert.equal(markRes.marks.cards[fx.card.id]?.note, `Card note (unchanged-${format})`);
    assert.equal(markRes.marks.roomNote, `Still editable (${format})`);
    assert.equal(fx.getExtractCalls(), 0);

    const persisted = JSON.parse(readFileSync(fx.roomsFile, "utf8")).rooms.find(r => r.id === fx.room.id);
    assert.equal(persisted.changes.sourceRevision, fx.preEditV2);
  }
});

test("Conf118 M1: stale legacy sourceRevision is retired to non-matching v2 sentinel and cannot resurrect across edits", async () => {
  const legacyHash = value => createHash("sha256").update(String(value ?? "").trim()).digest("hex").slice(0, 12);
  const computeLegacyRevisions = room => {
    const latest = latestCompletedRound(room);
    const slateHash = legacyHash(room?.slate ?? "");
    const activeDocs = (Array.isArray(room?.docs) ? room.docs : [])
      .filter(d => d && d.enabled !== false && typeof d.text === "string" && d.text.trim())
      .map(d => `${d.id ?? ""}:${d.name ?? ""}:${d.text}`)
      .join("\0");
    const docsHash = legacyHash(activeDocs);
    const imageIdSet = new Set();
    for (const img of Array.isArray(room?.pendingImages) ? room.pendingImages : []) {
      if (typeof img?.id === "string" && img.id.trim()) imageIdSet.add(img.id.trim());
    }
    for (const r of Array.isArray(room?.rounds) ? room.rounds : []) {
      for (const img of Array.isArray(r?.images) ? r.images : []) {
        if (typeof img?.id === "string" && img.id.trim()) imageIdSet.add(img.id.trim());
      }
    }
    const attach5 = legacyHash(`images:${Array.from(imageIdSet).sort().join(",")}`);
    const attach6 = legacyHash(`images:${effectiveRoomImagesKey(room)}`);
    const metaHash = legacyHash(`${effectiveRoomTitle(room)}\0${effectiveSeatLegendKey(room)}`);
    if (!latest) {
      return {
        fivePart: `none::${slateHash}:${docsHash}:${attach5}`,
        sixPart: `none::${slateHash}:${docsHash}:${attach6}:${metaHash}`,
      };
    }
    const repliesHash = legacyHash(
      latest.replies
        .filter(isContributingReply)
        .map(r => `${r.seatIndex ?? ""}:${r.seat?.label ?? ""}:${r.seat?.model ?? ""}:${r.text.trim()}`)
        .join("\0"),
    );
    const roundPart = latest.roundId || "round";
    return {
      fivePart: `${roundPart}:${repliesHash}:${slateHash}:${docsHash}:${attach5}`,
      sixPart: `${roundPart}:${repliesHash}:${slateHash}:${docsHash}:${attach6}:${metaHash}`,
    };
  };

  for (const format of ["sixPart", "fivePart"]) {
    for (const nextSlate of ["    - first", "- first"]) {
      const label = `${format}-${nextSlate.startsWith(" ") ? "indented" : "exact"}`;
      let extractCalls = 0;
      opts.baseHome = mkdtempSync(join(tmpdir(), `conf118-m1-${label}-`));
      opts.runExtractor = async () => {
        extractCalls += 1;
        return JSON.stringify({
          cards: [{
            section: "Plan",
            title: `Conf118 M1 ${label} card #${extractCalls}`,
            today: "Not stated",
            todayQuote: "",
            change: "Retire stale legacy revisions permanently",
            modelsFor: [friendlyModelName(seatA.label || seatA.model)],
          }],
        });
      };
      service = createConferenceRoom(opts);
      const room = await service.create({ title: `Conf118 ${label}`, squad: "efi", lineup, slate: "- first" });
      const gen = await call("POST", `rooms/${room.id}/changes/generate`);
      assert.equal(gen.status, 200);
      assert.equal(gen.changes.final, true);
      const card = gen.changes.cards[0];
      const oldCardsRev = revOf(gen.changes);

      const mark = await call("PATCH", `rooms/${room.id}/changes/marks`, {
        cardsRevision: oldCardsRev,
        cardId: card.id,
        fingerprint: card.fingerprint,
        mark: "keep",
        note: `History note (${label})`,
        roomNote: `History room note (${label})`,
      });
      assert.equal(mark.status, 200);

      // Persist legacy sourceRevision for "- first", then mutate Slate to "- second" before upgrade (stale).
      const roomsFile = join(opts.baseHome, "conference-rooms.json");
      const disk = JSON.parse(readFileSync(roomsFile, "utf8"));
      const targetRoom = disk.rooms.find(r => r.id === room.id);
      const legacyRev = computeLegacyRevisions(targetRoom)[format];
      assert.ok(!legacyRev.startsWith("v2:"));
      targetRoom.changes.sourceRevision = legacyRev;
      targetRoom.slate = "- second";
      writeFileSync(roomsFile, JSON.stringify(disk, null, 2));

      const expectedRetired = `v2:stale-legacy:${createHash("sha256").update(legacyRev).digest("hex")}`;
      extractCalls = 0;
      service = createConferenceRoom(opts);

      // Pre-edit upgrade runs directly inside PATCH /rooms/:id without any prior GET /changes.
      const patchRes = await call("PATCH", `rooms/${room.id}`, { slate: nextSlate });
      assert.equal(patchRes.status, 200);

      const afterPatchDisk = JSON.parse(readFileSync(roomsFile, "utf8")).rooms.find(r => r.id === room.id);
      assert.equal(afterPatchDisk.changes.sourceRevision, expectedRetired);
      assert.match(afterPatchDisk.changes.sourceRevision, /^v2:stale-legacy:[0-9a-f]{64}$/);
      assert.equal(afterPatchDisk.changes.cards.length, 1);
      assert.equal(afterPatchDisk.changes.cards[0].id, card.id);
      assert.equal(afterPatchDisk.changes.marks.cards[card.id]?.mark, "keep");
      assert.equal(afterPatchDisk.changes.marks.cards[card.id]?.note, `History note (${label})`);
      assert.equal(afterPatchDisk.changes.marks.roomNote, `History room note (${label})`);

      const getRes = await call("GET", `rooms/${room.id}/changes`);
      assert.equal(getRes.status, 200);
      assert.equal(getRes.changes.final, false);
      assert.equal(getRes.needsGenerate, true);
      assert.match(getRes.changes.sourceRevision, /^v2:[0-9a-f]{24}$/);
      assert.notEqual(getRes.changes.sourceRevision, expectedRetired);

      const markRes = await call("PATCH", `rooms/${room.id}/changes/marks`, {
        cardsRevision: oldCardsRev,
        cardId: card.id,
        fingerprint: card.fingerprint,
        mark: "cut",
        note: "Should not overwrite history",
      });
      assert.equal(markRes.status, 409);

      // History remains intact after rejected mark PATCH.
      const afterRejectDisk = JSON.parse(readFileSync(roomsFile, "utf8")).rooms.find(r => r.id === room.id);
      assert.equal(afterRejectDisk.changes.sourceRevision, expectedRetired);
      assert.equal(afterRejectDisk.changes.cards[0].id, card.id);
      assert.equal(afterRejectDisk.changes.marks.cards[card.id]?.mark, "keep");
      assert.equal(afterRejectDisk.changes.marks.cards[card.id]?.note, `History note (${label})`);
      assert.equal(afterRejectDisk.changes.marks.roomNote, `History room note (${label})`);

      // Regenerating archives the retired stale changes and marks cleanly into changesHistory.
      const regenRes = await call("POST", `rooms/${room.id}/changes/generate`);
      assert.equal(regenRes.status, 200);
      assert.equal(regenRes.changes.final, true);
      assert.equal(extractCalls, 1);
      assert.match(regenRes.changes.sourceRevision, /^v2:[0-9a-f]{24}$/);

      const afterRegenDisk = JSON.parse(readFileSync(roomsFile, "utf8")).rooms.find(r => r.id === room.id);
      assert.equal(afterRegenDisk.changesHistory?.length, 1);
      assert.equal(afterRegenDisk.changesHistory[0].sourceRevision, expectedRetired);
      assert.equal(afterRegenDisk.changesHistory[0].cards[0].id, card.id);
      assert.equal(afterRegenDisk.changesHistory[0].marks.cards[card.id]?.mark, "keep");
      assert.equal(afterRegenDisk.changesHistory[0].marks.cards[card.id]?.note, `History note (${label})`);
      assert.equal(afterRegenDisk.changesHistory[0].marks.roomNote, `History room note (${label})`);
    }
  }
});

test("Conf120 H1: pickExtractorSeat binds extraction strictly to room.lineup backends (local-only, single hosted, empty)", async () => {
  // 1. Real provider registry: local-only ollama/qwen3-coder:30b must NEVER select claude-sonnet-5-5.
  const realRegistryCaps = {
    disabledProviders: [],
    cappedProviders: [],
    ignoreDiskCaps: true,
    guestCliVersion: () => "cli 1.0.0",
  };
  const localOnlyRoom = {
    title: "Local Only",
    lineup: [{ provider: "opencode", model: "ollama/qwen3-coder:30b" }],
    slate: "## Plan\n- Keep everything local",
    rounds: [],
  };
  const pickedLocalReal = pickExtractorSeat(localOnlyRoom, realRegistryCaps);
  assert.ok(pickedLocalReal, "expected local ollama seat to be selected when available");
  assert.equal(pickedLocalReal.model, "ollama/qwen3-coder:30b");
  assert.notEqual(pickedLocalReal.provider, "claude");

  // 2. Local-only lineup with hosted opencode-go (same CLI wrapper!) and claude-sonnet-5-5 available:
  //    must pick only ollama/qwen3-coder:30b, never opencode-go/* or claude-sonnet-5-5.
  const mockGuestSpec = { kind: "http", path: "/api/chat", parserKind: "plain-text" };
  const mockToolsOff = { probedAt: "2026-12-20", transcriptRef: "test-proof", toolsAllowed: [] };
  const mixedProvidersCaps = {
    disabledProviders: [],
    cappedProviders: [],
    ignoreDiskCaps: true,
    guestCliVersion: () => "cli 1.0.0",
    providers: {
      claude: {
        models: [{ id: "claude-sonnet-5-5", label: "Sonnet", family: "claude", status: "active" }],
        oneShotToolsOff: mockToolsOff,
        oneShotGuest: mockGuestSpec,
      },
      codex: {
        models: [{ id: "gpt-6.2-sol", label: "Sol", family: "codex", status: "active" }],
        oneShotToolsOff: mockToolsOff,
        oneShotGuest: mockGuestSpec,
      },
      "antigravity-cli": {
        models: [
          { id: "gemini-helium", label: "Helium", family: "gemini", status: "active" },
          { id: "claude-sonnet-5-5-medium", label: "AGY Sonnet", family: "claude", status: "active" },
        ],
        oneShotToolsOff: mockToolsOff,
        oneShotGuest: mockGuestSpec,
      },
      opencode: {
        models: [
          { id: "opencode-go/deepseek-v4.1-flash", label: "DeepSeek", family: "deepseek", status: "active" },
          { id: "ollama/qwen3-coder:30b", label: "Qwen Local", family: "qwen", status: "trial" },
        ],
        oneShotToolsOff: mockToolsOff,
        oneShotGuest: mockGuestSpec,
      },
    },
  };
  assert.equal(pickExtractorSeat(localOnlyRoom, mixedProvidersCaps)?.model, "ollama/qwen3-coder:30b");

  // 3. Hosted opencode-go lineup must NOT cross into local ollama or claude.
  const opencodeGoRoom = {
    title: "OpenCode Go Only",
    lineup: [{ provider: "opencode", model: "opencode-go/deepseek-v4.1-flash" }],
    slate: "## Plan\n- Stay on opencode-go",
    rounds: [],
  };
  assert.equal(pickExtractorSeat(opencodeGoRoom, mixedProvidersCaps)?.model, "opencode-go/deepseek-v4.1-flash");

  // 4. Local-only lineup when NO authorized tools-off local seat is available:
  //    must return null and extractRoomChanges must fall back without dispatching to hosted models.
  const hostedOnlyCaps = {
    disabledProviders: [],
    cappedProviders: [],
    ignoreDiskCaps: true,
    guestCliVersion: () => "cli 1.0.0",
    providers: {
      claude: mixedProvidersCaps.providers.claude,
      opencode: {
        models: [{ id: "opencode-go/deepseek-v4.1-flash", label: "DeepSeek", family: "deepseek", status: "active" }],
        oneShotToolsOff: mockToolsOff,
        oneShotGuest: mockGuestSpec,
      },
    },
  };
  assert.equal(pickExtractorSeat(localOnlyRoom, hostedOnlyCaps), null);
  const localToolsOnlyCaps = {
    disabledProviders: [],
    cappedProviders: [],
    ignoreDiskCaps: true,
    guestCliVersion: () => "cli 1.0.0",
    providers: {
      claude: mixedProvidersCaps.providers.claude,
      opencode: {
        models: [{ id: "ollama/qwen3-coder:30b", label: "Qwen Local", family: "qwen", status: "trial" }],
        oneShotToolsOff: mockToolsOff,
        oneShotGuest: mockGuestSpec,
      },
    },
    localRoutes: {
      ollama: {
        runner: "opencode",
        label: "Ollama (local)",
        npm: "@ai-sdk/openai-compatible",
        baseUrlEnv: "VS_OLLAMA_BASE_URL",
        defaultBaseUrl: "http://127.0.0.1:11434/v1",
        oneShotToolsOff: { probedAt: "2026-12-20", transcriptRef: "test-proof", toolsAllowed: ["search_web"] },
        oneShotGuest: mockGuestSpec,
      },
    },
  };
  assert.equal(pickExtractorSeat(localOnlyRoom, localToolsOnlyCaps), null);
  const localFallback = await extractRoomChanges(localOnlyRoom, { capOpts: hostedOnlyCaps });
  assert.equal(localFallback.source, "fallback");
  assert.match(localFallback.error, /no available/i);

  // 5. Single hosted-provider lineup (codex / openai) must NEVER select claude-sonnet-5-5.
  const codexRoom = {
    title: "Codex Only",
    lineup: [{ provider: "codex", model: "gpt-5.4" }],
    slate: "## Plan\n- Keep on codex",
    rounds: [],
  };
  assert.equal(pickExtractorSeat(codexRoom, mixedProvidersCaps)?.model, "gpt-6.2-sol");
  assert.equal(pickExtractorSeat({ ...codexRoom, lineup: [{ provider: "openai", model: "gpt-5.4" }] }, mixedProvidersCaps)?.model, "gpt-6.2-sol");
  const claudeOnlyCaps = {
    disabledProviders: [],
    cappedProviders: [],
    ignoreDiskCaps: true,
    guestCliVersion: () => "cli 1.0.0",
    providers: { claude: mixedProvidersCaps.providers.claude },
  };
  assert.equal(pickExtractorSeat(codexRoom, claudeOnlyCaps), null);
  const codexFallback = await extractRoomChanges(codexRoom, { capOpts: claudeOnlyCaps });
  assert.equal(codexFallback.source, "fallback");
  assert.match(codexFallback.error, /no available/i);

  // 6. antigravity-cli gemini lineup must NOT select direct claude or agy-claude.
  const geminiRoom = {
    title: "Gemini Only",
    lineup: [{ provider: "antigravity-cli", model: "gemini-helium" }],
    slate: "## Plan\n- Keep on gemini",
    rounds: [],
  };
  assert.equal(pickExtractorSeat(geminiRoom, mixedProvidersCaps)?.model, "gemini-helium");

  // 7. Empty / unresolvable lineup fails closed -> null -> plain fallback.
  for (const lineup of [[], undefined, null, [{ model: "claude-sonnet-5-5" }], [{}]]) {
    const emptyRoom = { title: "Empty", lineup, slate: "## Plan\n- Empty", rounds: [] };
    assert.equal(pickExtractorSeat(emptyRoom, mixedProvidersCaps), null);
  }
  const emptyFallback = await extractRoomChanges(
    { title: "Empty", lineup: [], slate: "## Plan\n- Empty", rounds: [] },
    { capOpts: mixedProvidersCaps },
  );
  assert.equal(emptyFallback.source, "fallback");
  assert.match(emptyFallback.error, /no available/i);
});

test("Conf122 H1: revalidates live room lineup and state after warmGuestSeats before outbound dispatch", async () => {
  const mockGuestSpec = { kind: "http", path: "/api/chat", parserKind: "plain-text" };
  const mockToolsOff = { probedAt: "2026-12-20", transcriptRef: "test-proof", toolsAllowed: [] };
  const capOpts = {
    disabledProviders: [],
    cappedProviders: [],
    ignoreDiskCaps: true,
    guestCliVersion: () => "cli 1.0.0",
    providers: {
      claude: {
        models: [{ id: "claude-sonnet-5-5", label: "Sonnet", family: "claude", status: "active" }],
        oneShotToolsOff: mockToolsOff,
        oneShotGuest: mockGuestSpec,
      },
      opencode: {
        models: [{ id: "ollama/qwen3-coder:30b", label: "Qwen Local", family: "qwen", status: "trial" }],
        oneShotToolsOff: mockToolsOff,
        oneShotGuest: mockGuestSpec,
      },
    },
  };
  const makePausedWarm = () => {
    let release;
    let markStarted;
    const started = new Promise(resolve => { markStarted = resolve; });
    const warmGuestSeats = async () => {
      markStarted();
      await new Promise(resolve => { release = resolve; });
    };
    return { warmGuestSeats, started, resume: () => release() };
  };

  // (a) Hosted backend removed during warm-up (revision changed) -> run NEVER called.
  const initialRoom = {
    id: "room-h1-a",
    squad: "efi",
    title: "Warmup Removal",
    lineup: [
      { provider: "claude", model: "claude-sonnet-5-5" },
      { provider: "opencode", model: "ollama/qwen3-coder:30b" },
    ],
    slate: "## Existing material\n- Camp fires burn for six hours.",
    docs: [],
    rounds: [],
  };
  let liveRoom = structuredClone(initialRoom);
  let dispatched = [];
  const fakeRev = r => JSON.stringify(r?.lineup ?? []);
  const warmA = makePausedWarm();
  const resAPromise = extractRoomChanges(initialRoom, {
    capOpts,
    warmGuestSeats: warmA.warmGuestSeats,
    guestRunFor: seat => async () => {
      dispatched.push(seat);
      return { ok: true, text: JSON.stringify({ cards: [{ section: "S", title: "T", change: "C", modelsFor: ["Sonnet"] }] }) };
    },
    getLiveRoom: () => liveRoom,
    expectedRevision: fakeRev(initialRoom),
    getSourceRevision: fakeRev,
  });
  await warmA.started;
  liveRoom = { ...liveRoom, lineup: [{ provider: "opencode", model: "ollama/qwen3-coder:30b" }] };
  warmA.resume();
  const resA = await resAPromise;
  assert.equal(dispatched.length, 0, "must never dispatch after hosted backend is removed during warm-up");
  assert.equal(resA.source, "fallback");
  assert.match(resA.error, /changed before card extraction/i);

  // (b) Hosted backend removed during warm-up with NO revision callback -> liveRoom lineup still blocks hosted backend.
  const warmB = makePausedWarm();
  dispatched = [];
  let liveRoomB = structuredClone(initialRoom);
  const resBPromise = extractRoomChanges(initialRoom, {
    capOpts,
    warmGuestSeats: warmB.warmGuestSeats,
    guestRunFor: seat => async () => {
      dispatched.push(seat);
      return { ok: true, text: JSON.stringify({ cards: [{ section: "S", title: "T", change: "C", modelsFor: ["Qwen Local"] }] }) };
    },
    getLiveRoom: () => liveRoomB,
  });
  await warmB.started;
  liveRoomB = { ...liveRoomB, lineup: [{ provider: "opencode", model: "ollama/qwen3-coder:30b" }] };
  warmB.resume();
  const resB = await resBPromise;
  assert.equal(resB.source, "model");
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].model, "ollama/qwen3-coder:30b", "must select only from liveRoom lineup, never removed hosted backend");

  // (c) All backends removed during warm-up -> run NEVER called.
  const warmC = makePausedWarm();
  dispatched = [];
  let liveRoomC = structuredClone(initialRoom);
  const resCPromise = extractRoomChanges(initialRoom, {
    capOpts,
    warmGuestSeats: warmC.warmGuestSeats,
    guestRunFor: seat => async () => {
      dispatched.push(seat);
      return { ok: true, text: "{}" };
    },
    getLiveRoom: () => liveRoomC,
  });
  await warmC.started;
  liveRoomC = { ...liveRoomC, lineup: [] };
  warmC.resume();
  const resC = await resCPromise;
  assert.equal(dispatched.length, 0);
  assert.equal(resC.source, "fallback");
  assert.match(resC.error, /no available model/i);

  // (d) Round started during warm-up -> run NEVER called.
  const warmD = makePausedWarm();
  dispatched = [];
  let liveRoomD = structuredClone(initialRoom);
  const resDPromise = extractRoomChanges(initialRoom, {
    capOpts,
    warmGuestSeats: warmD.warmGuestSeats,
    guestRunFor: seat => async () => {
      dispatched.push(seat);
      return { ok: true, text: "{}" };
    },
    getLiveRoom: () => liveRoomD,
    expectedRevision: fakeRev(initialRoom),
    getSourceRevision: fakeRev,
  });
  await warmD.started;
  liveRoomD = { ...liveRoomD, rounds: [{ roundId: "r-live", status: "running", replies: [] }] };
  warmD.resume();
  const resD = await resDPromise;
  assert.equal(dispatched.length, 0);
  assert.equal(resD.source, "fallback");
  assert.match(resD.error, /round in progress/i);

  // (e) Room deleted during warm-up -> run NEVER called.
  const warmE = makePausedWarm();
  dispatched = [];
  let liveRoomE = structuredClone(initialRoom);
  const resEPromise = extractRoomChanges(initialRoom, {
    capOpts,
    warmGuestSeats: warmE.warmGuestSeats,
    guestRunFor: seat => async () => {
      dispatched.push(seat);
      return { ok: true, text: "{}" };
    },
    getLiveRoom: () => liveRoomE,
  });
  await warmE.started;
  liveRoomE = null;
  warmE.resume();
  const resE = await resEPromise;
  assert.equal(dispatched.length, 0);
  assert.equal(resE.source, "fallback");
  assert.match(resE.error, /no longer exists/i);

  // (f) Conference room service: patching lineup aborts in-flight generateChanges cleanly without overwriting live state.
  const room = await service.create({
    title: "Patch Abort",
    squad: "efi",
    lineup,
    slate: "## Plan\n- Keep camp tidy",
  });
  let abortedSignal = null;
  let releaseExt;
  let extStartedResolve;
  const extStarted = new Promise(resolve => { extStartedResolve = resolve; });
  opts.runExtractor = async ({ signal }) => {
    abortedSignal = signal;
    extStartedResolve();
    await new Promise(resolve => {
      releaseExt = resolve;
      signal.addEventListener("abort", resolve, { once: true });
    });
    return JSON.stringify({
      cards: [{ section: "Plan", title: "Stale card", change: "Should not persist", modelsFor: [seatA.label] }],
    });
  };
  const genPromise = service.generateChanges(room.id);
  await extStarted;
  await service.patch(room.id, { lineup: [seatB] });
  assert.equal(abortedSignal?.aborted, true, "lineup patch must abort in-flight extraction");
  releaseExt?.();
  const genRes = await genPromise;
  assert.equal(genRes.error, undefined, "aborted generation must not return spurious error");
  assert.equal(stored().find(r => r.id === room.id).changes, undefined, "aborted generation must not persist stale changes");
});

test("Conf122 M1: persisted seats with provider and missing/empty model never authorize extraction", async () => {
  const mockGuestSpec = { kind: "http", path: "/api/chat", parserKind: "plain-text" };
  const mockToolsOff = { probedAt: "2026-12-20", transcriptRef: "test-proof", toolsAllowed: [] };
  const capsAll = {
    disabledProviders: [],
    cappedProviders: [],
    ignoreDiskCaps: true,
    guestCliVersion: () => "cli 1.0.0",
    providers: {
      claude: {
        models: [{ id: "claude-sonnet-5-5", label: "Sonnet", family: "claude", status: "active" }],
        oneShotToolsOff: mockToolsOff,
        oneShotGuest: mockGuestSpec,
      },
      "antigravity-cli": {
        models: [
          { id: "gemini-helium", label: "Helium", family: "gemini", status: "active" },
          { id: "claude-sonnet-5-5-medium", label: "AGY Sonnet", family: "claude", status: "active" },
        ],
        oneShotToolsOff: mockToolsOff,
        oneShotGuest: mockGuestSpec,
      },
      opencode: {
        models: [
          { id: "opencode-go/deepseek-v4.1-flash", label: "DeepSeek", family: "deepseek", status: "active" },
          { id: "ollama/qwen3-coder:30b", label: "Qwen Local", family: "qwen", status: "trial" },
        ],
        oneShotToolsOff: mockToolsOff,
        oneShotGuest: mockGuestSpec,
      },
    },
  };
  const incompleteSeats = [
    { provider: "antigravity-cli" },
    { provider: "antigravity-cli", model: "" },
    { provider: "antigravity-cli", model: "   " },
    { provider: "opencode" },
    { provider: "opencode", model: "" },
    { provider: "ollama" },
    { provider: "ollama", model: "" },
    { provider: "claude" },
    { provider: "claude", model: "" },
    { provider: "claude", model: "   " },
    { model: "claude-sonnet-5-5" },
    {},
  ];
  for (const badSeat of incompleteSeats) {
    const room = { title: "Incomplete Seat", lineup: [badSeat], slate: "## Plan\n- Stay safe", rounds: [] };
    assert.equal(pickExtractorSeat(room, capsAll), null, `expected null for ${JSON.stringify(badSeat)}`);
  }
  const fallback = await extractRoomChanges(
    { title: "AGY Missing Model", lineup: [{ provider: "antigravity-cli" }], slate: "## Plan\n- Stay safe", rounds: [] },
    {
      capOpts: capsAll,
      warmGuestSeats: async () => {},
      guestRunFor: () => async () => { throw new Error("must not be called"); },
    },
  );
  assert.equal(fallback.source, "fallback");
  assert.match(fallback.error, /no available model/i);
});

test("Conf122 M2: adding unrelated enabled context docs keeps valid Slate quotes grounded", () => {
  const quote = "Camp fires burn for six hours and require dry cedar.";
  const payload = JSON.stringify({
    cards: [
      {
        section: "Camp",
        title: "Fire duration",
        today: quote,
        todayQuote: quote,
        change: "Extend camp fires to eight hours.",
        modelsFor: [seatA.label],
        picture: { kind: "swap", before: "Six hours", after: "Eight hours" },
      },
      {
        section: "Camp",
        title: "Proposal text rejected",
        today: "Extend camp fires to eight hours.",
        todayQuote: "Extend camp fires to eight hours.",
        change: "Extend camp fires to eight hours.",
        modelsFor: [seatA.label],
      },
    ],
  });
  const slate = [
    "## Camp rules",
    quote,
    "",
    "## Proposed changes",
    "- Extend camp fires to eight hours.",
  ].join("\n");

  const cases = [
    { name: "no docs", docs: [] },
    {
      name: "short unrelated doc",
      docs: [{ name: "unrelated.md", enabled: true, text: "Trading posts open at sunrise on weekdays." }],
    },
    {
      name: "large unrelated doc",
      docs: [{ name: "long-notes.md", enabled: true, text: `Unrelated lore. ${"The river bends west past old pines. ".repeat(600)}` }],
    },
    {
      name: "unrelated doc with priority baseline heading",
      docs: [{ name: "world-baseline.md", enabled: true, text: "## Existing material\n- Wolves patrol the north ridge at night." }],
    },
  ];

  for (const tc of cases) {
    const room = { title: "Camp Fire Test", lineup, slate, docs: tc.docs, rounds: [] };
    const packetWithBaseline = buildChangesPacketWithBaseline(room);
    assert.ok(packetWithBaseline.packetText.includes(quote), `${tc.name}: quote must be in extractor packet`);
    assert.ok(packetWithBaseline.baselineCorpus.includes(quote), `${tc.name}: quote must remain in baseline corpus`);
    const parsed = validateChangesPayload(payload, room, packetWithBaseline);
    assert.equal(parsed.cards[0].today, quote, `${tc.name}: valid Slate quote must not become Not stated`);
    assert.equal(parsed.cards[0].todayQuote, quote, `${tc.name}: todayQuote must be preserved`);
    assert.equal(parsed.cards[1].today, "Not stated", `${tc.name}: proposal text must stay rejected`);
  }
});

test("Conf124 H1: abort in-flight extraction on doc/image/title/slate/eviction and enforce beforeSend across CLI, HTTP, and ACP", async () => {
  const mockToolsOff = { probedAt: "2026-12-20", transcriptRef: "test-proof", toolsAllowed: [] };
  const makeHttpCaps = () => ({
    disabledProviders: [],
    cappedProviders: [],
    ignoreDiskCaps: true,
    guestCliVersion: () => "cli 1.0.0",
    providers: {
      claude: {
        models: [{ id: "claude-sonnet-5-5", label: "Sonnet", family: "claude", status: "active" }],
        oneShotToolsOff: mockToolsOff,
        oneShotGuest: { kind: "http", path: "/api/chat", parserKind: "plain-text" },
      },
      opencode: {
        models: [{ id: "ollama/qwen3-coder:30b", label: "Qwen Local", family: "qwen", status: "trial" }],
        oneShotToolsOff: mockToolsOff,
        oneShotGuest: { kind: "http", path: "/api/chat", parserKind: "plain-text" },
      },
    },
  });
  const makeBaseRoom = () => ({
    id: "room-conf124-h1",
    squad: "efi",
    title: "BeforeSend Room",
    lineup: [
      { provider: "claude", model: "claude-sonnet-5-5" },
      { provider: "opencode", model: "ollama/qwen3-coder:30b" },
    ],
    slate: "## Existing material\n- Camp fires burn for six hours.",
    docs: [{ id: "doc-1", name: "rules.md", enabled: true, text: "Lanterns stay lit until dawn." }],
    rounds: [],
  });
  const fakeRev = r => JSON.stringify({ title: r?.title, slate: r?.slate, lineup: r?.lineup, docs: r?.docs });

  // 1. HTTP transport: pause inside guest runner setup (after extractRoomChanges calls run),
  //    then mutate room (disable doc, remove doc, evict room, remove hosted backend).
  //    fetchImpl must NEVER be called.
  const httpCases = [
    { name: "disable doc", mutate: r => ({ ...r, docs: r.docs.map(d => ({ ...d, enabled: false })) }) },
    { name: "remove doc", mutate: r => ({ ...r, docs: [] }) },
    { name: "evict room", mutate: () => null },
    { name: "remove hosted backend", mutate: r => ({ ...r, lineup: [{ provider: "opencode", model: "ollama/qwen3-coder:30b" }] }) },
  ];
  for (const tc of httpCases) {
    const initial = makeBaseRoom();
    let liveRoom = structuredClone(initial);
    let fetchCalls = 0;
    let enteredRun;
    let releaseRun;
    const runStarted = new Promise(resolve => { enteredRun = resolve; });
    const runPromise = extractRoomChanges(initial, {
      capOpts: makeHttpCaps(),
      warmGuestSeats: async () => {},
      guestRunFor: seat => async runOpts => {
        enteredRun();
        await new Promise(resolve => { releaseRun = resolve; });
        return runGuestSeat(seat, {
          ...runOpts,
          fetchImpl: async () => {
            fetchCalls += 1;
            return { ok: true, body: null };
          },
        });
      },
      getLiveRoom: () => liveRoom,
      expectedRevision: fakeRev(initial),
      getSourceRevision: fakeRev,
    });
    await runStarted;
    liveRoom = tc.mutate(liveRoom);
    releaseRun();
    const res = await runPromise;
    assert.equal(fetchCalls, 0, `HTTP fetch must never fire after: ${tc.name}`);
    assert.equal(res.source, "fallback", `expected fallback after: ${tc.name}`);
  }

  // 2. CLI transport: mutate room inside runGuestCli's async setup (after warmGuestSeat & pre-meter check,
  //    right before spawnNoShell). spawnImpl must NEVER be called.
  const cliCases = [
    { name: "disable doc", mutate: r => ({ ...r, docs: r.docs.map(d => ({ ...d, enabled: false })) }) },
    { name: "evict room", mutate: () => null },
    { name: "remove hosted backend", mutate: r => ({ ...r, lineup: [{ provider: "opencode", model: "ollama/qwen3-coder:30b" }] }) },
  ];
  for (const tc of cliCases) {
    const initial = makeBaseRoom();
    let liveRoom = structuredClone(initial);
    let spawnCalls = 0;
    let versionCalls = 0;
    let mutated = false;
    const cliCaps = {
      disabledProviders: [],
      cappedProviders: [],
      ignoreDiskCaps: true,
      guestCliVersion: () => {
        versionCalls += 1;
        // Call 1: pickExtractorSeat/guestSeats; Call 2: runGuestSeat warmGuestSeat;
        // Call 3: findSeat; Call 4: runGuestCli guestCliVerdictAsync (inside CLI setup).
        if (versionCalls >= 4 && !mutated) {
          mutated = true;
          liveRoom = tc.mutate(structuredClone(liveRoom));
        }
        return "claude 1.0.0";
      },
      providers: {
        claude: {
          cli: "claude",
          models: [{ id: "claude-sonnet-5-5", label: "Sonnet", family: "claude", status: "active" }],
          oneShotToolsOff: { ...mockToolsOff, cliVersions: ["claude 1.0.0"] },
          oneShotGuest: { kind: "cli", args: ["--print", "{model}"], parserKind: "plain-text" },
        },
        opencode: {
          models: [{ id: "ollama/qwen3-coder:30b", label: "Qwen Local", family: "qwen", status: "trial" }],
          oneShotToolsOff: mockToolsOff,
          oneShotGuest: { kind: "http", path: "/api/chat", parserKind: "plain-text" },
        },
      },
    };
    const res = await extractRoomChanges(initial, {
      capOpts: cliCaps,
      warmGuestSeats: async () => {},
      guestRunFor: seat => runOpts => runGuestSeat(seat, {
        ...runOpts,
        spawnImpl: () => {
          spawnCalls += 1;
          throw new Error("spawn must never be called");
        },
      }),
      getLiveRoom: () => liveRoom,
      expectedRevision: fakeRev(initial),
      getSourceRevision: fakeRev,
    });
    assert.ok(versionCalls >= 4, `expected CLI setup probe to run for: ${tc.name} (got ${versionCalls})`);
    assert.equal(spawnCalls, 0, `CLI spawn must never fire after: ${tc.name}`);
    assert.equal(res.source, "fallback", `expected fallback after: ${tc.name}`);
  }

  // 3. ACP transport: (a) pre-spawn beforeSend blocks spawnImpl entirely;
  //    (b) post-handshake beforeSend blocks session/prompt from ever being written to stdin.
  const acpEntry = { cli: "grok", oneShotGuest: { kind: "acp", cli: "grok", args: ["agent", "stdio"], mode: "ask" } };
  let acpSpawnCalls = 0;
  await assert.rejects(
    () => runGuestAcp(acpEntry, "grok-sub/grok-4.7", {
      prompt: "secret prompt",
      loginCheck: () => {},
      beforeSend: () => ({ ok: false, error: "room evicted" }),
      spawnImpl: () => {
        acpSpawnCalls += 1;
        throw new Error("must not spawn");
      },
    }),
    err => err?.beforeSendAborted === true && /room evicted/.test(err.message),
  );
  assert.equal(acpSpawnCalls, 0, "ACP pre-spawn beforeSend must prevent spawn");

  let allowSend = true;
  const sentMethods = [];
  const acpPromptErr = await runGuestAcp(acpEntry, "grok-sub/grok-4.7", {
    prompt: "must never reach provider",
    loginCheck: () => {},
    beforeSend: () => (allowSend ? { ok: true } : { ok: false, error: "doc disabled" }),
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.exitCode = null;
      child.kill = () => {
        child.exitCode = 0;
        child.emit("exit", 0);
        return true;
      };
      let buf = "";
      child.stdin.setEncoding("utf8");
      child.stdin.on("data", chunk => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          sentMethods.push(msg.method);
          if (msg.method === "initialize") {
            child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\n");
          } else if (msg.method === "session/new") {
            child.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                sessionId: "sess-1",
                modes: { availableModes: [{ id: "ask" }] },
                models: { currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7" }] },
              },
            }) + "\n");
          } else if (msg.method === "session/set_mode") {
            // Mutate authorization right before session/prompt would be sent.
            allowSend = false;
            child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { currentModeId: "ask" } }) + "\n");
          }
        }
      });
      return child;
    },
  }).then(() => null, err => err);
  assert.equal(acpPromptErr?.beforeSendAborted, true, `expected beforeSendAborted error, got: ${acpPromptErr}`);
  assert.match(acpPromptErr?.message ?? "", /doc disabled/);
  assert.equal(sentMethods.includes("session/prompt"), false, "session/prompt must never be sent after beforeSend fails");

  // 4. Conference room service: changeDoc (disable/remove), patch (title/slate),
  //    addImage/removeImage, and room eviction abort in-flight generateChanges immediately.
  const startPausedExtraction = async roomId => {
    let signal = null;
    let entered;
    let release;
    const started = new Promise(resolve => { entered = resolve; });
    opts.runExtractor = async ctx => {
      signal = ctx.signal;
      entered();
      await new Promise(resolve => {
        release = resolve;
        ctx.signal.addEventListener("abort", resolve, { once: true });
      });
      return JSON.stringify({ cards: [{ section: "S", title: "Stale", change: "Must not save", modelsFor: [seatA.label] }] });
    };
    const promise = service.generateChanges(roomId);
    await started;
    return { promise, getSignal: () => signal, release: () => release?.() };
  };

  const room = await service.create({
    title: "Abort Mutations",
    squad: "efi",
    lineup,
    slate: "## Existing material\n- Camp fires burn for six hours.",
    docs: [{ name: "notes.md", text: "Lanterns stay lit until dawn." }],
  });
  const docId = room.docs[0].id;

  // Disable doc
  const runDisable = await startPausedExtraction(room.id);
  await service.changeDoc(room.id, { docId, input: { enabled: false } });
  assert.equal(runDisable.getSignal()?.aborted, true, "disabling doc must abort in-flight extraction");
  runDisable.release();
  await runDisable.promise;

  // Re-enable & remove doc
  await service.changeDoc(room.id, { docId, input: { enabled: true } });
  const runRemove = await startPausedExtraction(room.id);
  await service.changeDoc(room.id, { docId, remove: true });
  assert.equal(runRemove.getSignal()?.aborted, true, "removing doc must abort in-flight extraction");
  runRemove.release();
  await runRemove.promise;

  // Patch title
  const runTitle = await startPausedExtraction(room.id);
  await service.patch(room.id, { title: "Renamed Room" });
  assert.equal(runTitle.getSignal()?.aborted, true, "title patch must abort in-flight extraction");
  runTitle.release();
  await runTitle.promise;

  // Patch slate
  const runSlate = await startPausedExtraction(room.id);
  await service.patch(room.id, { slate: "## Existing material\n- Camp fires burn for seven hours." });
  assert.equal(runSlate.getSignal()?.aborted, true, "slate patch must abort in-flight extraction");
  runSlate.release();
  await runSlate.promise;

  // Add & remove image
  const pngBytes = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082", "hex");
  const runAddImg = await startPausedExtraction(room.id);
  const { image } = await service.addImage(room.id, { mime: "image/png", name: "map.png", bytes: pngBytes });
  assert.equal(runAddImg.getSignal()?.aborted, true, "addImage must abort in-flight extraction");
  runAddImg.release();
  await runAddImg.promise;

  const runRmImg = await startPausedExtraction(room.id);
  await service.removeImage(room.id, image.id);
  assert.equal(runRmImg.getSignal()?.aborted, true, "removeImage must abort in-flight extraction");
  runRmImg.release();
  await runRmImg.promise;

  assert.equal(stored().find(r => r.id === room.id).changes, undefined, "none of the aborted extractions may persist");

  // Room eviction at CONFERENCE_ROOMS_KEEP aborts the evicted room's in-flight extraction.
  const runEvict = await startPausedExtraction(room.id);
  for (let i = 1; i < CONFERENCE_ROOMS_KEEP; i++) {
    await service.create({ title: `Filler ${i}`, squad: "efi", lineup, slate: "" });
  }
  await service.create({ title: "Evictor", squad: "efi", lineup, slate: "" });
  assert.equal(runEvict.getSignal()?.aborted, true, "evicting room must abort its in-flight extraction");
  runEvict.release();
  await runEvict.promise;
  assert.equal(stored().some(r => r.id === room.id), false, "evicted room must stay gone");
});

test("Conf124 M1: preserve marks and notes for unchanged rooms saved with prior v2 revisions while invalidating on real edits", async () => {
  const hashV2 = (room, packetText, baselineParts) => {
    const latest = latestCompletedRound(room);
    const activeDocs = (Array.isArray(room?.docs) ? room.docs : [])
      .filter(d => d && d.enabled !== false && typeof d.text === "string" && d.text.trim())
      .map(d => [d.id ?? "", d.name ?? "", d.text]);
    const contributingReplies = latest && Array.isArray(latest.replies)
      ? latest.replies
        .filter(isContributingReply)
        .map(r => [r.seatIndex ?? "", r.seat?.label ?? "", r.seat?.model ?? "", r.text])
      : [];
    const payload = JSON.stringify([
      latest?.roundId ?? null,
      packetText,
      baselineParts,
      effectiveRoomTitle(room),
      effectiveSeatLegendKey(room),
      effectiveRoomImagesKey(room),
      typeof room?.slate === "string" ? room.slate : "",
      activeDocs,
      contributingReplies,
    ]);
    return `v2:${createHash("sha256").update(payload).digest("hex").slice(0, 24)}`;
  };

  const roomsFile = join(opts.baseHome, "conference-rooms.json");
  const cases = [
    {
      name: "slate + enabled doc (pre-3090de571 omitted slate from baselineParts)",
      slate: "## Camp rules\n- Camp fires burn for six hours.\n\n## Proposed changes\n- Extend to eight hours.",
      docs: [{ name: "unrelated.md", text: "Trading posts open at sunrise." }],
    },
    {
      name: "proposals before existing material with subsection (pre-3090de571 and pre-M2)",
      slate: [
        "## Proposals",
        "- Extend camp fires to eight hours.",
        "",
        "## Existing material",
        "- Camp fires burn for six hours.",
        "",
        "### Sub-section",
        "- Lanterns need oil every evening.",
      ].join("\n"),
      docs: [],
    },
  ];

  for (const tc of cases) {
    const room = await service.create({
      title: `Migrate ${tc.name}`,
      squad: "efi",
      lineup,
      slate: tc.slate,
      docs: tc.docs,
    });
    const current = buildChangesPacketWithBaseline(room);
    const currentRev = hashV2(room, current.packetText, current.baselineParts);
    const priorVariants = buildPriorV2PacketVariants(room);
    assert.equal(priorVariants.length, 3, `${tc.name}: expected pre-3090de571, pre-M2, and grouped-nested prior v2 variants`);
    const priorRevs = priorVariants.map(v => hashV2(room, v.packetText, v.baselineParts));
    assert.ok(priorRevs.some(r => r !== currentRev), `${tc.name}: expected at least one distinct prior v2 revision`);

    for (const savedRev of new Set(priorRevs)) {
      const card = {
        id: "camp-fire-001",
        section: "Camp",
        title: "Fire duration",
        today: "Camp fires burn for six hours.",
        todayQuote: "Camp fires burn for six hours.",
        change: "Extend to eight hours.",
        why: "Longer night coverage",
        size: "S",
        modelsFor: [seatA.label],
        modelsAgainst: [],
        split: false,
        picture: { kind: "swap", before: "Camp fires burn for six hours.", after: "Eight hours" },
      };
      card.fingerprint = cardProposalFingerprint(card);

      const disk = JSON.parse(readFileSync(roomsFile, "utf8"));
      const target = disk.rooms.find(r => r.id === room.id);
      target.changes = {
        roundId: null,
        sourceRoundId: null,
        sourceRevision: savedRev,
        generatedAt: "2026-12-27T11:00:00.000Z",
        source: "model",
        final: true,
        cards: [card],
        questions: [],
        marks: {
          cards: { [card.id]: { mark: "keep", note: "Saved card note", fingerprint: card.fingerprint } },
          questions: {},
          roomNote: "Saved owner room note",
        },
      };
      writeFileSync(roomsFile, JSON.stringify(disk, null, 2));

      const fetched = await call("GET", `rooms/${room.id}/changes`);
      assert.equal(fetched.status, 200);
      assert.equal(fetched.changes.final, true, `${tc.name} (${savedRev}): must remain final`);
      assert.equal(Boolean(fetched.needsGenerate), false, `${tc.name} (${savedRev}): must not require regenerate`);
      assert.equal(fetched.changes.sourceRevision, currentRev, `${tc.name} (${savedRev}): must upgrade to current v2 revision`);
      assert.equal(fetched.changes.marks.cards[card.id]?.mark, "keep");
      assert.equal(fetched.changes.marks.cards[card.id]?.note, "Saved card note");
      assert.equal(fetched.changes.marks.roomNote, "Saved owner room note");
    }

    // Real source edit still invalidates immediately.
    await service.patch(room.id, { slate: `${tc.slate}\n- Extra line edited.` });
    const afterEdit = await call("GET", `rooms/${room.id}/changes`);
    assert.equal(afterEdit.changes.final, false, `${tc.name}: real edit must invalidate migrated revision`);
    assert.equal(afterEdit.needsGenerate, true, `${tc.name}: real edit must set needsGenerate=true`);
  }
});

test("Conf124 M2: preserve heading ancestry so nested baseline subsections stay valid and proposal subsections stay rejected", () => {
  const room = {
    title: "Heading Ancestry Preservation",
    lineup,
    slate: [
      "## Proposals",
      "- Move camp lantern duty to dawn.",
      "",
      "### Proposal details",
      "- Reduce lantern oil ration by half.",
      "",
      "## Existing material",
      "- Camp fires burn for six hours.",
      "",
      "### Sub-section",
      "- Lanterns require oil refills every evening.",
      "",
      "#### Deeper nested note",
      "- Backup wick kits are stored under the bunk.",
      "",
      "### Proposed tweaks inside baseline",
      "- Double the wick kit allocation.",
      "",
      "### Tent lighting",
      "- One lantern hangs beside each tent door.",
    ].join("\n"),
    docs: [],
    rounds: [],
  };

  const packetWithBaseline = buildChangesPacketWithBaseline(room);
  for (const validQuote of [
    "Camp fires burn for six hours.",
    "Lanterns require oil refills every evening.",
    "Backup wick kits are stored under the bunk.",
    "One lantern hangs beside each tent door.",
  ]) {
    assert.ok(packetWithBaseline.packetText.includes(validQuote), `packet must include: ${validQuote}`);
    assert.ok(packetWithBaseline.baselineCorpus.includes(validQuote), `baselineCorpus must include: ${validQuote}`);
  }
  for (const proposalQuote of [
    "Move camp lantern duty to dawn.",
    "Reduce lantern oil ration by half.",
    "Double the wick kit allocation.",
  ]) {
    assert.ok(!packetWithBaseline.baselineCorpus.includes(proposalQuote), `baselineCorpus must exclude: ${proposalQuote}`);
  }

  const parsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Camp",
        title: "Top baseline",
        today: "Camp fires burn for six hours.",
        todayQuote: "Camp fires burn for six hours.",
        change: "Extend to eight hours.",
        modelsFor: [seatA.label],
      },
      {
        section: "Camp",
        title: "Nested subsection under Existing material",
        today: "Lanterns require oil refills every evening.",
        todayQuote: "Lanterns require oil refills every evening.",
        change: "Switch to solar lanterns.",
        modelsFor: [seatA.label],
      },
      {
        section: "Camp",
        title: "Deeper nested note under Existing material",
        today: "Backup wick kits are stored under the bunk.",
        todayQuote: "Backup wick kits are stored under the bunk.",
        change: "Move kits to supply crate.",
        modelsFor: [seatA.label],
      },
      {
        section: "Camp",
        title: "Sibling baseline after nested proposal",
        today: "One lantern hangs beside each tent door.",
        todayQuote: "One lantern hangs beside each tent door.",
        change: "Add a second lantern per tent.",
        modelsFor: [seatA.label],
      },
      {
        section: "Camp",
        title: "Preceding proposal rejected",
        today: "Move camp lantern duty to dawn.",
        todayQuote: "Move camp lantern duty to dawn.",
        change: "Move duty to dawn.",
        modelsFor: [seatA.label],
      },
      {
        section: "Camp",
        title: "Subheading under preceding proposal rejected",
        today: "Reduce lantern oil ration by half.",
        todayQuote: "Reduce lantern oil ration by half.",
        change: "Cut oil ration.",
        modelsFor: [seatA.label],
      },
      {
        section: "Camp",
        title: "Nested proposal inside Existing material rejected",
        today: "Double the wick kit allocation.",
        todayQuote: "Double the wick kit allocation.",
        change: "Double wick kits.",
        modelsFor: [seatA.label],
      },
    ],
  }), room, packetWithBaseline);

  assert.equal(parsed.cards[0].today, "Camp fires burn for six hours.");
  assert.equal(parsed.cards[1].today, "Lanterns require oil refills every evening.");
  assert.equal(parsed.cards[2].today, "Backup wick kits are stored under the bunk.");
  assert.equal(parsed.cards[3].today, "One lantern hangs beside each tent door.");
  assert.equal(parsed.cards[4].today, "Not stated");
  assert.equal(parsed.cards[5].today, "Not stated");
  assert.equal(parsed.cards[6].today, "Not stated");
});

test("Conf126 M1 (idea-3996): model extraction queued behind store write lock rechecks round and cancellation inside lock", async () => {
  const roomsFile = join(opts.baseHome, "conference-rooms.json");
  const lockFile = `${roomsFile}.lock`;
  let extractCalls = 0;
  let extractorEntered;
  let releaseExtractor;
  opts.runExtractor = async () => {
    extractCalls += 1;
    if (extractCalls === 1) {
      return JSON.stringify({
        cards: [{
          section: "Camp",
          title: "Saved initial card",
          today: "Camp fires burn for six hours.",
          todayQuote: "Camp fires burn for six hours.",
          change: "Keep initial card intact",
          modelsFor: [friendlyModelName(seatA.label || seatA.model)],
        }],
      });
    }
    extractorEntered?.();
    await new Promise(resolve => { releaseExtractor = resolve; });
    return JSON.stringify({
      cards: [{
        section: "Camp",
        title: "Stale queued model card",
        today: "Camp fires burn for six hours.",
        todayQuote: "Camp fires burn for six hours.",
        change: "Must never overwrite while round is running",
        modelsFor: [friendlyModelName(seatA.label || seatA.model)],
      }],
    });
  };
  service = createConferenceRoom(opts);

  const room = await service.create({
    title: "Lock Queue Race",
    squad: "efi",
    lineup,
    slate: "## Existing material\n- Camp fires burn for six hours.",
  });
  const initialGen = await service.generateChanges(room.id);
  assert.equal(initialGen.final, true);
  assert.equal(initialGen.source, "model");
  assert.equal(initialGen.cards[0].title, "Saved initial card");

  const markRes = await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardsRevision: revOf(initialGen),
    cardId: initialGen.cards[0].id,
    fingerprint: initialGen.cards[0].fingerprint,
    mark: "keep",
    note: "Preserve me",
    roomNote: "Owner note stays intact",
  });
  assert.equal(markRes.status, 200);

  // Advance sourceRevision so a second extraction is valid and will produce a model card.
  await service.changeDoc(room.id, { input: { name: "notes.md", text: "Lanterns stay lit until dawn.", enabled: true } });
  const beforeDisk = JSON.parse(readFileSync(roomsFile, "utf8"));
  const beforeRoom = beforeDisk.rooms.find(r => r.id === room.id);
  const beforeChangesSnapshot = structuredClone(beforeRoom.changes);
  const beforeHistorySnapshot = structuredClone(beforeRoom.changesHistory);

  // Start extraction #2 and pause it inside the extractor.
  const enteredPromise = new Promise(resolve => { extractorEntered = resolve; });
  const genPromise = service.generateChanges(room.id);
  await enteredPromise;

  // Hold the store lock so extraction #2 passes the pre-lock abort check and queues behind the lock.
  let acquired = false;
  try {
    acquired = tryCreateLock(lockFile, process.pid, { budgetMs: 0 });
    assert.equal(acquired, true, "expected to acquire conference-rooms.json.lock");

    // Release the extractor so it completes and blocks on updateJsonFile().
    releaseExtractor();
    await new Promise(resolve => setTimeout(resolve, 40));

    // Simulate a round starting and committing while extraction #2 is queued behind the lock.
    const disk = JSON.parse(readFileSync(roomsFile, "utf8"));
    const target = disk.rooms.find(r => r.id === room.id);
    target.rounds.push({
      roundId: "r-queued-race",
      ts: new Date().toISOString(),
      owner: "Run a fresh round",
      status: "running",
      replies: [],
      slateBefore: target.slate,
      slateAfter: target.slate,
      slateParseOk: false,
    });
    const stampedUpdatedAt = "2026-12-27T12:30:00.000Z";
    target.updatedAt = stampedUpdatedAt;
    writeFileSync(roomsFile, JSON.stringify(disk, null, 2));

    // Release the lock: extraction #2 now enters the locked write callback with a running round on disk.
    rmSync(lockFile, { force: true });
    acquired = false;

    const genResult = await genPromise;
    assert.equal(genResult.final, false, "aborted/round-blocked queued write must not return final model cards");
    assert.notEqual(genResult.cards?.[0]?.title, "Stale queued model card");

    const afterRoom = stored().find(r => r.id === room.id);
    assert.equal(afterRoom.rounds.at(-1)?.status, "running");
    assert.equal(afterRoom.updatedAt, stampedUpdatedAt, "queued extraction must not persist any write while round is running");
    assert.deepEqual(afterRoom.changes, beforeChangesSnapshot, "saved cards and marks must remain untouched");
    assert.deepEqual(afterRoom.changesHistory, beforeHistorySnapshot, "changesHistory must remain untouched");
  } finally {
    if (acquired) rmSync(lockFile, { force: true });
  }

  // Also cover a non-final running round (hasRunningRound vs last-round-only check).
  const staleRoundDisk = JSON.parse(readFileSync(roomsFile, "utf8"));
  const staleTarget = staleRoundDisk.rooms.find(r => r.id === room.id);
  staleTarget.rounds.push({
    roundId: "r-after-still-running",
    ts: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    owner: "Second entry",
    status: "done",
    replies: [],
    slateBefore: staleTarget.slate,
    slateAfter: staleTarget.slate,
    slateParseOk: false,
  });
  writeFileSync(roomsFile, JSON.stringify(staleRoundDisk, null, 2));
  const blockedAgain = await service.generateChanges(room.id);
  assert.equal(blockedAgain.final, false);
  assert.equal(extractCalls, 2, "must not start extraction while any round is running");
});

test("Conf126 M3 (idea-3998): list() and get() skip packet hashing across 40 rooms while single-room paths still migrate", async () => {
  const roomsFile = join(opts.baseHome, "conference-rooms.json");
  const legacyHash = value => createHash("sha256").update(String(value ?? "").trim()).digest("hex").slice(0, 12);
  const computeFivePart = room => {
    const slateHash = legacyHash(room?.slate ?? "");
    const activeDocs = (Array.isArray(room?.docs) ? room.docs : [])
      .filter(d => d && d.enabled !== false && typeof d.text === "string" && d.text.trim())
      .map(d => `${d.id ?? ""}:${d.name ?? ""}:${d.text}`)
      .join("\0");
    const docsHash = legacyHash(activeDocs);
    const attach5 = legacyHash("images:");
    return `none::${slateHash}:${docsHash}:${attach5}`;
  };

  const rooms = [];
  for (let i = 0; i < 40; i++) {
    const slate = `## Existing material\n- Rule ${i} stays active for six hours.\n\n## Proposed changes\n- Extend rule ${i} to eight hours.`;
    const room = {
      id: `perf-room-${i}`,
      squad: "efi",
      title: `Perf Room ${i}`,
      archived: false,
      slate,
      slateFlagged: false,
      lineup,
      finalizer: 0,
      docs: [{ id: `doc-${i}`, name: `doc-${i}.md`, text: `Context for room ${i}.\n`.repeat(20), enabled: true, pinned: false, chars: 0 }],
      pendingImages: [],
      rounds: [],
      createdAt: "2026-12-27T10:00:00.000Z",
      updatedAt: "2026-12-27T10:00:00.000Z",
    };
    const card = {
      id: `card-${i}`,
      section: "Rules",
      title: `Rule ${i}`,
      today: `Rule ${i} stays active for six hours.`,
      todayQuote: `Rule ${i} stays active for six hours.`,
      change: `Extend rule ${i} to eight hours.`,
      why: "Consistency",
      size: "S",
      modelsFor: [seatA.label],
      modelsAgainst: [],
      split: false,
      picture: { kind: "swap", before: `Rule ${i} stays active for six hours.`, after: "Eight hours" },
    };
    card.fingerprint = cardProposalFingerprint(card);
    room.changes = {
      roundId: null,
      sourceRoundId: null,
      sourceRevision: `v2:${String(i).padStart(24, "0")}`,
      generatedAt: "2026-12-27T10:05:00.000Z",
      source: "model",
      final: true,
      cards: [card],
      questions: [],
      marks: { cards: { [card.id]: { mark: "keep", note: `Note ${i}`, fingerprint: card.fingerprint } }, questions: {}, roomNote: `Room note ${i}` },
    };
    rooms.push(room);
  }

  // Room 0: valid 5-part legacy revision (must stay untouched by list()/get(), migrate on getChanges).
  const legacyRoom0Rev = computeFivePart(rooms[0]);
  rooms[0].changes.sourceRevision = legacyRoom0Rev;

  // Room 1: stale 5-part legacy revision (must stay untouched by list()/get()/room-0 access, retire on room-1 patch).
  const staleRoom1Rev = computeFivePart({ ...rooms[1], slate: "## Existing material\n- Old slate before edit." });
  rooms[1].changes.sourceRevision = staleRoom1Rev;
  const expectedStaleSentinel = `v2:stale-legacy:${createHash("sha256").update(staleRoom1Rev).digest("hex")}`;

  // Room 2: second valid 5-part legacy revision (must remain untouched when room 0 or room 1 is accessed/edited).
  const legacyRoom2Rev = computeFivePart(rooms[2]);
  rooms[2].changes.sourceRevision = legacyRoom2Rev;

  writeFileSync(roomsFile, JSON.stringify({ rooms }, null, 2));
  service = createConferenceRoom(opts);

  let hashCalls = 0;
  const origCreateHash = crypto.createHash;
  crypto.createHash = (...args) => {
    hashCalls += 1;
    return origCreateHash(...args);
  };
  syncBuiltinESMExports();
  try {
    // 1. list() across 40 rooms with saved revisions must do zero hashing.
    hashCalls = 0;
    const listed = service.list({ squad: "efi" });
    assert.equal(listed.length, 40);
    assert.equal(listed.every(r => !("changes" in r) && !("changesHistory" in r)), true);
    assert.equal(hashCalls, 0, "list() must not build or hash packets for any room");

    // 2. get(id) on a single room must also do zero hashing.
    hashCalls = 0;
    const fetchedRoom = service.get("perf-room-3");
    assert.equal(fetchedRoom.id, "perf-room-3");
    assert.equal(hashCalls, 0, "get(id) must not build or hash packets");

    // 3. Single-room getChanges() on room 0 migrates room 0 and proves our spy catches hashing.
    hashCalls = 0;
    const room0Changes = service.getChanges("perf-room-0");
    assert.equal(hashCalls > 0, true, "spy must observe hashing during single-room getChanges()");
    assert.equal(room0Changes.changes.final, true);
    assert.equal(Boolean(room0Changes.needsGenerate), false);
    assert.match(room0Changes.changes.sourceRevision, /^v2:[0-9a-f]{24}$/);
    assert.equal(room0Changes.changes.marks.cards["card-0"]?.mark, "keep");
    assert.equal(room0Changes.changes.marks.roomNote, "Room note 0");

    // Unrelated legacy rooms remain untouched on disk.
    const afterGet0 = stored();
    assert.equal(afterGet0.find(r => r.id === "perf-room-1").changes.sourceRevision, staleRoom1Rev);
    assert.equal(afterGet0.find(r => r.id === "perf-room-2").changes.sourceRevision, legacyRoom2Rev);

    // 4. Single-room pre-edit patch() on room 1 retires room 1's stale legacy revision without touching room 2.
    await service.patch("perf-room-1", { slate: "## Existing material\n- Edited again." });
    const afterPatch1 = stored();
    assert.equal(afterPatch1.find(r => r.id === "perf-room-1").changes.sourceRevision, expectedStaleSentinel);
    assert.equal(afterPatch1.find(r => r.id === "perf-room-2").changes.sourceRevision, legacyRoom2Rev);

    // 5. list() after migrations still does zero hashing.
    hashCalls = 0;
    assert.equal(service.list({ squad: "efi" }).length, 40);
    assert.equal(hashCalls, 0, "list() must keep doing zero hashing after migrations");
  } finally {
    crypto.createHash = origCreateHash;
    syncBuiltinESMExports();
  }
});

test("shared conference model name rules preserve exact display names for friendly and inline tables", () => {
  const cases = [
    // Empty / whitespace
    ["", "", "Using  and ()."],
    ["   ", "", "Using     and (   )."],
    // GPT / Codex
    ["gpt-6.2-sol", "Sol", "Using Sol and (Sol)."],
    ["gpt-6.2-sol-low", "Sol", "Using Sol and (Sol)."],
    ["gpt-6.2-sol-medium", "Sol", "Using Sol and (Sol)."],
    ["gpt-6.2-sol-high", "Sol", "Using Sol and (Sol)."],
    ["gpt-6.2-sol-xhigh", "Sol", "Using Sol and (Sol)."],
    ["codex/gpt-6.2-sol", "Sol", "Using Sol and (Sol)."],
    ["codex/gpt-6.2-sol-high", "Sol", "Using Sol and (Sol)."],
    ["gpt-6.3-astra", "Astra", "Using Astra and (Astra)."],
    ["codex/gpt-6.3-astra-medium", "Astra", "Using Astra and (Astra)."],
    ["sol", "Sol", "Using sol and (sol)."],
    ["Sol", "Sol", "Using Sol and (Sol)."],
    ["astra", "Astra", "Using astra and (astra)."],
    ["ASTRA", "Astra", "Using ASTRA and (ASTRA)."],
    // Gemini
    ["gemini-4-neon", "Neon", "Using Neon and (Neon)."],
    ["gemini-4-neon-low", "Neon", "Using Neon and (Neon)."],
    ["gemini-neon", "Neon", "Using Neon and (Neon)."],
    ["google/gemini-4-neon-high", "Neon", "Using Neon and (Neon)."],
    ["gemini-4-carbon", "Carbon", "Using Carbon and (Carbon)."],
    ["gemini-4-carbon-xhigh", "Carbon", "Using Carbon and (Carbon)."],
    ["gemini-4-hydrogen", "Hydrogen", "Using Hydrogen and (Hydrogen)."],
    ["gemini-4-hydrogen-medium", "Hydrogen", "Using Hydrogen and (Hydrogen)."],
    ["gemini-helium", "Helium", "Using Helium and (Helium)."],
    ["google/gemini-helium", "Helium", "Using Helium and (Helium)."],
    ["neon", "Neon", "Using neon and (neon)."],
    ["carbon", "Carbon", "Using carbon and (carbon)."],
    ["hydrogen", "Hydrogen", "Using hydrogen and (hydrogen)."],
    ["helium", "Helium", "Using helium and (helium)."],
    // Claude
    ["claude-opus-5-5", "Opus", "Using Opus and (Opus)."],
    ["claude-opus-5-5-high", "Opus", "Using Opus and (Opus)."],
    ["anthropic/claude-opus-5-5", "Opus", "Using Opus and (Opus)."],
    ["claude-sonnet-5-5", "Sonnet", "Using Sonnet and (Sonnet)."],
    ["antigravity/claude-sonnet-5-5-medium", "Sonnet", "Using Sonnet and (Sonnet)."],
    ["claude-haiku-5-5", "Haiku", "Using Haiku and (Haiku)."],
    ["claude-fable-5-2", "Fable", "Using Fable and (Fable)."],
    ["opus", "Opus", "Using opus and (opus)."],
    ["Claude Opus 5.5", "Opus", "Using Opus and (Opus)."],
    ["Opus 5.5", "Opus", "Using Opus and (Opus)."],
    ["sonnet", "Sonnet", "Using sonnet and (sonnet)."],
    ["Claude Sonnet 5.5", "Sonnet", "Using Sonnet and (Sonnet)."],
    ["haiku", "Haiku", "Using haiku and (haiku)."],
    ["Claude Haiku 5.5", "Haiku", "Using Haiku and (Haiku)."],
    ["fable", "Fable", "Using fable and (fable)."],
    ["Claude Fable 5.2", "Fable", "Using Fable and (Fable)."],
    // Kimi (prefixed and bare)
    ["kimi", "Kimi", "Using kimi and (kimi)."],
    ["Kimi", "Kimi", "Using Kimi and (Kimi)."],
    ["kimi2", "Kimi", "Using kimi2 and (kimi2)."],
    ["kimi-k3.1-pro", "Kimi", "Using Kimi and (Kimi)."],
    ["opencode-go/kimi-k3.1-pro", "Kimi", "Using Kimi and (Kimi)."],
    ["vendor/kimi-k2", "Kimi", "Using Kimi and (Kimi)."],
    ["vendor/kimi", "Kimi", "Using vendor/kimi and (vendor/kimi)."],
    ["KIMI-K3.1-PRO", "Kimi", "Using Kimi and (Kimi)."],
    // Grok (prefixed, bare, and grok-sub)
    ["grok", "Grok", "Using grok and (grok)."],
    ["Grok", "Grok", "Using Grok and (Grok)."],
    ["grok2", "Grok", "Using grok2 and (grok2)."],
    ["grok-4.7", "Grok", "Using grok-4.7 and (grok-4.7)."],
    ["xai/grok-4.7", "Grok", "Using xai/grok-4.7 and (xai/grok-4.7)."],
    ["grok-sub/grok-4.7", "Grok", "Using Grok and (Grok)."],
    ["grok-sub/custom-build", "grok-sub/custom-build", "Using Grok and (Grok)."],
    ["vendor/grok-4.5", "Grok", "Using vendor/grok-4.5 and (vendor/grok-4.5)."],
    ["vendor/grok", "Grok", "Using vendor/grok and (vendor/grok)."],
    ["GROK-4.7", "Grok", "Using GROK-4.7 and (GROK-4.7)."],
    // Unknown / other families stay unchanged
    ["deepseek-v4-pro", "deepseek-v4-pro", "Using deepseek-v4-pro and (deepseek-v4-pro)."],
    ["opencode-go/deepseek-v4-pro", "opencode-go/deepseek-v4-pro", "Using opencode-go/deepseek-v4-pro and (opencode-go/deepseek-v4-pro)."],
    ["qwen/qwen3-coder", "qwen/qwen3-coder", "Using qwen/qwen3-coder and (qwen/qwen3-coder)."],
    ["meta-llama/llama-4-maverick", "meta-llama/llama-4-maverick", "Using meta-llama/llama-4-maverick and (meta-llama/llama-4-maverick)."],
    ["ollama/qwen3-coder:30b", "ollama/qwen3-coder:30b", "Using ollama/qwen3-coder:30b and (ollama/qwen3-coder:30b)."],
    ["glm-5.3", "glm-5.3", "Using glm-5.3 and (glm-5.3)."],
    ["minimax-m3", "minimax-m3", "Using minimax-m3 and (minimax-m3)."],
    ["unknown-model", "unknown-model", "Using unknown-model and (unknown-model)."],
    ["acme/forge-one", "acme/forge-one", "Using acme/forge-one and (acme/forge-one)."],
    ["gpt-5.4", "gpt-5.4", "Using gpt-5.4 and (gpt-5.4)."],
    ["gemini-2.5-pro", "gemini-2.5-pro", "Using gemini-2.5-pro and (gemini-2.5-pro)."],
  ];
  const room = { lineup: [], rounds: [] };
  for (const [id, expectedFriendly, expectedInline] of cases) {
    assert.equal(friendlyModelName(id), expectedFriendly, `friendlyModelName(${JSON.stringify(id)})`);
    assert.equal(matchFriendlyModelName(id), expectedFriendly, `matchFriendlyModelName(${JSON.stringify(id)})`);
    const sample = `Using ${id} and (${id}).`;
    assert.equal(replaceModelIds(sample, room), expectedInline, `replaceModelIds(${JSON.stringify(id)})`);
    let clientInline = sample;
    for (const [pattern, friendly] of INLINE_MODEL_RULES) {
      clientInline = clientInline.replace(pattern, friendly);
    }
    assert.equal(clientInline, expectedInline, `INLINE_MODEL_RULES(${JSON.stringify(id)})`);
  }
});

test("Conf126 M2 (idea-3997): budget nested baseline subsections individually, keep Refueling quote valid, and migrate grouped v2 revision", async () => {
  const refuelingFact = "Fuel cells are replaced every twelve hours at the north depot.";
  const nestedProposalChild = "Proposed drone bay doubles daily fuel usage.";
  const proposalCurrentState = "Proposed current state note must never ground Today.";

  const scenarios = [
    {
      name: "single very long subsection before Refueling (>12k grouped block)",
      subsections: [
        "### Long Generator History\n" + "Old turbine maintenance log entry describing bearings and gaskets. ".repeat(200),
      ],
    },
    {
      name: "multiple long subsections totaling near packet budget before Refueling",
      subsections: [
        "### Subsection Alpha\n" + "Alpha shelter power routing stays wired across both corridors. ".repeat(100),
        "### Subsection Beta\n" + "Beta battery banks charge off solar arrays during clear afternoons. ".repeat(100),
      ],
    },
  ];

  const hashV2 = (room, packetText, baselineParts) => {
    const latest = [...(room.rounds ?? [])].reverse().find(r => r.status === "done");
    const activeDocs = (room.docs ?? [])
      .filter(d => d && d.enabled !== false && typeof d.text === "string" && d.text.trim())
      .map(d => [d.id ?? "", d.name ?? "", d.text]);
    const contributingReplies = (latest?.replies ?? [])
      .filter(r => r?.status === "ok" && typeof r.text === "string" && r.text.trim())
      .map(r => [r.seatIndex ?? "", r.seat?.label ?? "", r.seat?.model ?? "", r.text]);
    const payload = JSON.stringify([
      latest?.roundId ?? null,
      packetText,
      baselineParts,
      effectiveRoomTitle(room),
      effectiveSeatLegendKey(room),
      effectiveRoomImagesKey(room),
      typeof room?.slate === "string" ? room.slate : "",
      activeDocs,
      contributingReplies,
    ]);
    return `v2:${createHash("sha256").update(payload).digest("hex").slice(0, 24)}`;
  };

  for (const sc of scenarios) {
    const slate = [
      "## Proposals",
      "- Switch depots to automated refueling arms.",
      "",
      "### Current state",
      `- ${proposalCurrentState}`,
      "",
      "## Existing material",
      "- Camp fires burn for six hours.",
      "",
      ...sc.subsections,
      "",
      "### Proposed tweaks inside baseline",
      "- Move the fuel depot closer to the gate.",
      "",
      "#### Nested detail under proposed tweaks",
      `- ${nestedProposalChild}`,
      "",
      "### Refueling",
      `- ${refuelingFact}`,
    ].join("\n");

    const room = { title: sc.name, lineup, slate, docs: [], rounds: [] };
    const packetWithBaseline = buildChangesPacketWithBaseline(room);
    assert.ok(
      packetWithBaseline.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS,
      `${sc.name}: packet length ${packetWithBaseline.packetText.length} must stay <= ${MAX_EXTRACTOR_PACKET_CHARS}`,
    );
    assert.ok(packetWithBaseline.packetText.includes(refuelingFact), `${sc.name}: packet must keep ### Refueling fact`);
    assert.ok(packetWithBaseline.baselineCorpus.includes(refuelingFact), `${sc.name}: baselineCorpus must keep ### Refueling fact`);
    assert.ok(!packetWithBaseline.baselineCorpus.includes(nestedProposalChild), `${sc.name}: nested proposal child must be excluded`);
    assert.ok(!packetWithBaseline.baselineCorpus.includes(proposalCurrentState), `${sc.name}: ### Current state under ## Proposals must be excluded`);

    const parsed = validateChangesPayload(JSON.stringify({
      cards: [
        {
          section: "Depot",
          title: "Refueling cadence",
          today: refuelingFact,
          todayQuote: refuelingFact,
          change: "Extend replacement cadence to sixteen hours.",
          modelsFor: [seatA.label],
        },
        {
          section: "Depot",
          title: "Nested proposal child rejected",
          today: nestedProposalChild,
          todayQuote: nestedProposalChild,
          change: "Adjust drone bay fuel.",
          modelsFor: [seatA.label],
        },
        {
          section: "Depot",
          title: "Proposal current state rejected",
          today: proposalCurrentState,
          todayQuote: proposalCurrentState,
          change: "Reject spoofed baseline under proposals.",
          modelsFor: [seatA.label],
        },
      ],
    }), room, packetWithBaseline);

    assert.equal(parsed.cards[0].today, refuelingFact, `${sc.name}: Refueling fact must validate as Today quote`);
    assert.equal(parsed.cards[0].todayQuote, refuelingFact, `${sc.name}: Refueling todayQuote must be preserved`);
    assert.equal(parsed.cards[1].today, "Not stated", `${sc.name}: child of nested proposal must stay rejected`);
    assert.equal(parsed.cards[2].today, "Not stated", `${sc.name}: ### Current state under ## Proposals must stay rejected`);
  }

  // Unchanged room saved with 5d5cf3e36's grouped nested v2 revision stays final with marks and notes preserved.
  const roomsFile = join(opts.baseHome, "conference-rooms.json");
  const migrationSlate = [
    "## Existing material",
    "- Camp fires burn for six hours.",
    "",
    "### Long Subsection",
    "Routine camp supply inventory note. ".repeat(120),
    "",
    "### Refueling",
    `- ${refuelingFact}`,
  ].join("\n");
  const room = await service.create({
    title: "Grouped V2 Migration",
    squad: "efi",
    lineup,
    slate: migrationSlate,
  });
  const current = buildChangesPacketWithBaseline(room);
  const currentRev = hashV2(room, current.packetText, current.baselineParts);
  const priorVariants = buildPriorV2PacketVariants(room);
  const groupedVariant = priorVariants[2];
  const groupedRev = hashV2(room, groupedVariant.packetText, groupedVariant.baselineParts);
  assert.notEqual(groupedRev, currentRev, "5d5cf3e36 grouped nested v2 revision must differ from individual subsection v2 revision");

  const card = {
    id: "refuel-001",
    section: "Depot",
    title: "Refueling cadence",
    today: refuelingFact,
    todayQuote: refuelingFact,
    change: "Extend to sixteen hours.",
    why: "Fewer depot runs",
    size: "S",
    modelsFor: [seatA.label],
    modelsAgainst: [],
    split: false,
    picture: { kind: "swap", before: refuelingFact, after: "Sixteen hours" },
  };
  card.fingerprint = cardProposalFingerprint(card);

  const disk = JSON.parse(readFileSync(roomsFile, "utf8"));
  const target = disk.rooms.find(r => r.id === room.id);
  target.changes = {
    roundId: null,
    sourceRoundId: null,
    sourceRevision: groupedRev,
    generatedAt: "2026-12-27T12:40:00.000Z",
    source: "model",
    final: true,
    cards: [card],
    questions: [],
    marks: {
      cards: { [card.id]: { mark: "keep", note: "Keep refueling note", fingerprint: card.fingerprint } },
      questions: {},
      roomNote: "Grouped v2 room note stays intact",
    },
  };
  writeFileSync(roomsFile, JSON.stringify(disk, null, 2));

  const fetched = await call("GET", `rooms/${room.id}/changes`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.changes.final, true, "grouped 5d5cf3e36 v2 revision must remain final");
  assert.equal(Boolean(fetched.needsGenerate), false, "grouped 5d5cf3e36 v2 revision must not require regenerate");
  assert.equal(fetched.changes.sourceRevision, currentRev, "migrated room must pin to new v2 revision");
  assert.equal(fetched.changes.marks.cards[card.id]?.mark, "keep");
  assert.equal(fetched.changes.marks.cards[card.id]?.note, "Keep refueling note");
  assert.equal(fetched.changes.marks.roomNote, "Grouped v2 room note stays intact");

  await service.patch(room.id, { slate: `${migrationSlate}\n- Real edit.` });
  const afterEdit = await call("GET", `rooms/${room.id}/changes`);
  assert.equal(afterEdit.changes.final, false, "real edit must still invalidate migrated grouped revision");
  assert.equal(afterEdit.needsGenerate, true);
});

test("Conf128 L1 (idea-4001): A->B->A mutation while write is queued aborts inside lock with store byte-for-byte unchanged", async () => {
  const roomsFile = join(opts.baseHome, "conference-rooms.json");
  const lockFile = `${roomsFile}.lock`;
  let extractCalls = 0;
  let capturedSignal = null;
  let extractorEntered;
  let releaseExtractor;
  opts.runExtractor = async (runOpts) => {
    extractCalls += 1;
    if (extractCalls === 1) {
      return JSON.stringify({
        cards: [{
          section: "Camp",
          title: "Saved initial card",
          today: "Camp fires burn for six hours.",
          todayQuote: "Camp fires burn for six hours.",
          change: "Keep initial card intact",
          modelsFor: [friendlyModelName(seatA.label || seatA.model)],
        }],
      });
    }
    capturedSignal = runOpts?.signal ?? null;
    extractorEntered?.();
    await new Promise(resolve => { releaseExtractor = resolve; });
    return JSON.stringify({
      cards: [{
        section: "Camp",
        title: "Stale cancelled A->B->A card",
        today: "Camp fires burn for six hours.",
        todayQuote: "Camp fires burn for six hours.",
        change: "Must never overwrite after A->B->A abort",
        modelsFor: [friendlyModelName(seatA.label || seatA.model)],
      }],
    });
  };
  service = createConferenceRoom(opts);

  const slateA = "## Existing material\n- Camp fires burn for six hours.";
  const slateB = "## Existing material\n- Camp fires burn for nine hours.";
  const room = await service.create({
    title: "ABA Lock Cancel Race",
    squad: "efi",
    lineup,
    slate: slateA,
  });
  const initialGen = await service.generateChanges(room.id);
  assert.equal(initialGen.final, true);
  assert.equal(initialGen.source, "model");
  assert.equal(initialGen.cards[0].title, "Saved initial card");

  const markRes = await call("PATCH", `rooms/${room.id}/changes/marks`, {
    cardsRevision: revOf(initialGen),
    cardId: initialGen.cards[0].id,
    fingerprint: initialGen.cards[0].fingerprint,
    mark: "keep",
    note: "Preserve across A->B->A",
    roomNote: "Owner note stays intact",
  });
  assert.equal(markRes.status, 200);

  // Advance sourceRevision so extraction #2 runs cleanly with no running round.
  await service.changeDoc(room.id, { input: { name: "notes.md", text: "Lanterns stay lit until dawn.", enabled: true } });
  const targetRevision = service.getChanges(room.id).changes.sourceRevision;
  const beforeChangesSnapshot = structuredClone(stored().find(r => r.id === room.id).changes);
  const beforeHistorySnapshot = structuredClone(stored().find(r => r.id === room.id).changesHistory);

  const enteredPromise = new Promise(resolve => { extractorEntered = resolve; });
  const genPromise = service.generateChanges(room.id);
  await enteredPromise;
  assert.ok(capturedSignal, "expected AbortSignal to be passed into runExtractor");
  assert.equal(capturedSignal.aborted, false);

  const origSetTimeout = globalThis.setTimeout;
  let capturedRetry = null;
  let acquired = false;
  try {
    acquired = tryCreateLock(lockFile, process.pid, { budgetMs: 0 });
    assert.equal(acquired, true, "expected to acquire conference-rooms.json.lock");

    // Capture the first 10ms withFileLock retry timer so genPromise stays deterministically queued
    // right after passing the pre-lock abort check and before executing its write callback.
    let retryCaught;
    const retryCaughtPromise = new Promise(resolve => { retryCaught = resolve; });
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (!capturedRetry && ms === 10) {
        capturedRetry = () => fn(...args);
        retryCaught();
        return { unref() {}, ref() {} };
      }
      return origSetTimeout(fn, ms, ...args);
    };

    releaseExtractor();
    await retryCaughtPromise;
    globalThis.setTimeout = origSetTimeout;
    assert.equal(capturedSignal.aborted, false, "job must pass the pre-lock check before A->B mutation");

    // Release lock so A->B and B->A patches execute cleanly while genPromise's retry is still paused.
    rmSync(lockFile, { force: true });
    acquired = false;

    await service.patch(room.id, { slate: slateB });
    assert.equal(capturedSignal.aborted, true, "A->B mutation must abort the queued extraction controller");

    await service.patch(room.id, { slate: slateA });
    assert.equal(service.getChanges(room.id).changes.sourceRevision, targetRevision, "B->A must restore exact targetRevision");
    assert.equal(stored().find(r => r.id === room.id).rounds.some(r => r.status === "running"), false, "no round must be running");

    const beforeRawBytes = readFileSync(roomsFile);

    // Resume genPromise's queued lock attempt: only abortController.signal.aborted can stop the write.
    const retry = capturedRetry;
    capturedRetry = null;
    retry();
    const genResult = await genPromise;

    assert.equal(extractCalls, 2);
    assert.equal(genResult.final, false, "aborted queued write must not return final model cards");
    assert.notEqual(genResult.cards?.[0]?.title, "Stale cancelled A->B->A card");
    assert.equal(readFileSync(roomsFile).equals(beforeRawBytes), true, "store must remain byte-for-byte unchanged");

    const afterRoom = stored().find(r => r.id === room.id);
    assert.deepEqual(afterRoom.changes, beforeChangesSnapshot, "saved cards and marks must remain untouched");
    assert.deepEqual(afterRoom.changesHistory, beforeHistorySnapshot, "changesHistory must remain untouched");
  } finally {
    globalThis.setTimeout = origSetTimeout;
    if (acquired) rmSync(lockFile, { force: true });
    if (capturedRetry) {
      const retry = capturedRetry;
      capturedRetry = null;
      retry();
    }
  }
});

test("Conf130 M1: 11,707-char History body + short ### Refueling fits in full and validates quote", () => {
  const refuelingFact = "Fuel swaps every day.";
  const historyBody = ("### History\n" + "Old turbine log entry. ").padEnd(11_707, "x");
  assert.equal(historyBody.length, 11_707);

  const slate = [
    "## Existing material",
    "",
    historyBody,
    "",
    "### Refueling",
    refuelingFact,
  ].join("\n");

  const room = { title: "Conf130 M1", lineup, slate, docs: [], rounds: [] };
  const packetWithBaseline = buildChangesPacketWithBaseline(room);
  assert.ok(
    packetWithBaseline.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS,
    `packet length ${packetWithBaseline.packetText.length} must stay <= ${MAX_EXTRACTOR_PACKET_CHARS}`,
  );
  assert.ok(packetWithBaseline.packetText.includes(refuelingFact), "packet must include trailing ### Refueling in full");
  assert.ok(packetWithBaseline.baselineCorpus.includes(refuelingFact), "baselineCorpus must include trailing ### Refueling");

  const parsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Depot",
        title: "Refueling cadence",
        today: refuelingFact,
        todayQuote: refuelingFact,
        change: "Switch to automated daily swaps.",
        modelsFor: [seatA.label],
      },
    ],
  }), room, packetWithBaseline);

  assert.equal(parsed.cards[0].today, refuelingFact, "trailing short subsection fitting in full must not be dropped");
  assert.equal(parsed.cards[0].todayQuote, refuelingFact);
});

test("Conf130 M2: 100-subsection attachment with 120-char filename deduplicates label and validates refueling fact", () => {
  const longName = `${"a".repeat(117)}.md`;
  assert.equal(longName.length, 120);
  const refuelingFact = "Fuel swaps every day.";

  const docLines = ["## Existing material"];
  for (let i = 1; i <= 99; i++) {
    docLines.push("", `### Section ${i}`, `Note ${i} describes depot wiring.`);
  }
  docLines.push("", "### Refueling", refuelingFact);

  const room = {
    title: "Conf130 M2",
    lineup,
    slate: "",
    docs: [{ name: longName, text: docLines.join("\n") }],
    rounds: [],
  };

  const packetWithBaseline = buildChangesPacketWithBaseline(room);
  assert.ok(
    packetWithBaseline.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS,
    `packet length ${packetWithBaseline.packetText.length} must stay <= ${MAX_EXTRACTOR_PACKET_CHARS}`,
  );
  assert.ok(
    packetWithBaseline.packetText.length < 5500,
    `deduplicated doc header packet should stay compact, got ${packetWithBaseline.packetText.length}`,
  );

  const label = `[Doc baseline: ${longName}]`;
  const labelOccurrences = packetWithBaseline.packetText.split(label).length - 1;
  assert.equal(labelOccurrences, 1, `source label must appear once, found ${labelOccurrences}`);
  assert.ok(packetWithBaseline.packetText.includes(refuelingFact), "packet must retain trailing refueling fact");

  const parsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Depot",
        title: "Refueling cadence",
        today: refuelingFact,
        todayQuote: refuelingFact,
        change: "Automate depot refueling.",
        modelsFor: [seatA.label],
      },
    ],
  }), room, packetWithBaseline);

  assert.equal(parsed.cards[0].today, refuelingFact);
  assert.equal(parsed.cards[0].todayQuote, refuelingFact);
});

test("Conf130 M3: 10 long baseline sections + 1 proposal preserves proposal and baseline facts without starving non-priority sections", () => {
  const proposalLine = "Install automated solar battery swap bays at the north depot.";
  const refuelingFact = "Fuel swaps every day.";
  const replyLine = "REPLY_MARKER: Sol agrees battery swaps reduce night shifts.";
  const slateParts = ["## Existing material"];
  for (let i = 1; i <= 9; i++) {
    slateParts.push(
      "",
      `### Baseline section ${i}`,
      `Baseline_${i}_start: ` + `Detailed existing camp logistics entry for sector ${i}. `.repeat(32),
    );
  }
  slateParts.push(
    "",
    "### Refueling",
    refuelingFact,
    "",
    "## Proposals",
    `- ${proposalLine}`,
  );

  const room = {
    title: "Conf130 M3",
    lineup,
    slate: slateParts.join("\n"),
    docs: [],
    rounds: [],
  };

  const packetWithBaseline = buildChangesPacketWithBaseline(room);
  assert.ok(
    packetWithBaseline.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS,
    `packet length ${packetWithBaseline.packetText.length} must stay <= ${MAX_EXTRACTOR_PACKET_CHARS}`,
  );
  assert.ok(packetWithBaseline.packetText.includes(proposalLine), "Slate proposal must never be starved out by baseline sections");
  assert.ok(packetWithBaseline.packetText.includes(refuelingFact), "### Refueling baseline subsection must be preserved");
  for (let i = 1; i <= 9; i++) {
    assert.ok(packetWithBaseline.packetText.includes(`Baseline_${i}_start:`), `baseline section ${i} must keep budgeted room`);
  }
  const slateLabelCount = packetWithBaseline.packetText.split("[Slate baseline]").length - 1;
  assert.equal(slateLabelCount, 1, "consecutive Slate baseline subsections should share one [Slate baseline] label");
  assert.ok(!packetWithBaseline.baselineCorpus.includes(proposalLine), "proposal must never enter baselineCorpus");

  const parsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Depot",
        title: "Daily refueling",
        today: refuelingFact,
        todayQuote: refuelingFact,
        change: proposalLine,
        modelsFor: [seatA.label],
      },
      {
        section: "Depot",
        title: "Proposal cannot ground Today",
        today: proposalLine,
        todayQuote: proposalLine,
        change: "Reject proposal spoof.",
        modelsFor: [seatA.label],
      },
    ],
  }), room, packetWithBaseline);

  assert.equal(parsed.cards[0].today, refuelingFact);
  assert.equal(parsed.cards[1].today, "Not stated");

  // Also ensure round replies are not starved when 10 long baseline sections + proposal are present.
  const roomWithReply = {
    ...room,
    rounds: [{
      roundId: "r1",
      status: "done",
      replies: [{ seatIndex: 0, seat: seatA, status: "ok", text: replyLine }],
    }],
  };
  const packetWithReply = buildChangesPacketWithBaseline(roomWithReply);
  assert.ok(packetWithReply.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS);
  assert.ok(packetWithReply.packetText.includes(proposalLine), "proposal must be preserved with replies present");
  assert.ok(packetWithReply.packetText.includes(replyLine), "round reply must be preserved with 10 long baseline sections");
  assert.ok(packetWithReply.packetText.includes(refuelingFact), "### Refueling must be preserved with replies present");
});

test("Conf132 M1: 40 baseline subsections + Refueling (<60-char allocation) + proposal + doc + reply grounds fact", () => {
  const refuelingFact = "Fuel swaps every day.";
  const proposalLine = "Install automated solar battery swap bays at the north depot.";
  const replyLine = "REPLY_MARKER: Sol agrees battery swaps reduce night shifts.";
  const docMarker = "DOC_MARKER: Legacy tank pressure logs.";

  const slateParts = ["## Existing material"];
  for (let i = 1; i <= 40; i++) {
    slateParts.push(
      "",
      `### Baseline section ${i}`,
      `Baseline_${i}_start: ` + `Detailed existing camp logistics entry for sector ${i}. `.repeat(6),
    );
  }
  slateParts.push(
    "",
    "### Refueling",
    `${refuelingFact} ` + "Additional routine refueling bay notes for operators. ".repeat(3),
    "",
    "## Proposals",
    `- ${proposalLine} ` + "Longer proposal detail describing rollout phases and wiring. ".repeat(80),
  );

  const room = {
    title: "Conf132 M1",
    lineup,
    slate: slateParts.join("\n"),
    docs: [{ name: "tanks.md", text: `${docMarker} ` + "Attachment note for legacy tanks. ".repeat(120) }],
    rounds: [{
      roundId: "r1",
      status: "done",
      replies: [{ seatIndex: 0, seat: seatA, status: "ok", text: `${replyLine} ` + "Detailed seat rationale. ".repeat(120) }],
    }],
  };

  const packetWithBaseline = buildChangesPacketWithBaseline(room);
  assert.ok(
    packetWithBaseline.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS,
    `packet length ${packetWithBaseline.packetText.length} must stay <= ${MAX_EXTRACTOR_PACKET_CHARS}`,
  );
  const lines = packetWithBaseline.packetText.split("\n");
  const refuelIdx = lines.findIndex(line => line.startsWith("### Refueling"));
  assert.ok(refuelIdx >= 0, "packet must emit ### Refueling subsection even when allocated < 60 chars");
  const refuelExcerpt = lines.slice(refuelIdx, refuelIdx + 2).join("\n");
  assert.ok(
    refuelExcerpt.length > 0 && refuelExcerpt.length < 60,
    `test must exercise sub-60-char allocation, got ${refuelExcerpt.length}: ${refuelExcerpt}`,
  );
  assert.ok(packetWithBaseline.packetText.includes(refuelingFact), "packet must retain refueling fact in sub-60-char excerpt");
  assert.ok(packetWithBaseline.baselineCorpus.includes(refuelingFact), "baselineCorpus must retain refueling fact");
  assert.ok(packetWithBaseline.packetText.includes(proposalLine), "proposal must remain present");
  assert.ok(packetWithBaseline.packetText.includes(docMarker), "attachment must remain present");
  assert.ok(packetWithBaseline.packetText.includes(replyLine), "completed reply must remain present");

  const parsed = validateChangesPayload(JSON.stringify({
    cards: [
      {
        section: "Depot",
        title: "Daily refueling",
        today: refuelingFact,
        todayQuote: refuelingFact,
        change: proposalLine,
        modelsFor: [seatA.label],
      },
    ],
  }), room, packetWithBaseline);

  assert.equal(parsed.cards[0].today, refuelingFact, "sub-60-char Refueling excerpt must ground Today");
  assert.equal(parsed.cards[0].todayQuote, refuelingFact);
});

test("Conf134 M1: 40 nested Slate subsections with long headings preserve body facts and quote grounding", () => {
  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  const fact = "Fuel swaps every day.";
  const proposal = "Install automated battery swaps.";
  const slate = [
    "## Existing material",
    ...Array.from({ length: 40 }, (_, n) =>
      "### Depot sector " + n + " existing equipment inventory and maintenance notes for operators\n"
      + (n === 0 ? fact : "The access rail closes each evening.") + " "
      + "Supporting text for this sector. ".repeat(5)),
    "## Proposals\n" + proposal + " " + "Detailed rollout plan. ".repeat(220),
  ].join("\n\n");
  const room = {
    title: "Depot",
    lineup: [seat],
    slate,
    docs: [{ name: "notes.md", text: "Legacy tanks. ".repeat(240) }],
    rounds: [{
      roundId: "r1",
      status: "done",
      replies: [{ seatIndex: 0, seat, status: "ok", text: "Detailed seat rationale. ".repeat(130) }],
    }],
  };

  const packet = buildChangesPacketWithBaseline(room);
  assert.ok(packet.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS);
  assert.equal(packet.packetText.includes(fact), true, "fact must be present in packet");
  assert.equal(packet.baselineCorpus.includes(fact), true, "fact must be present in baseline corpus");
  assert.equal(packet.packetText.includes(proposal), true, "proposal must remain present");

  const { cards: [card] } = validateChangesPayload(JSON.stringify({
    cards: [{
      section: "Depot",
      title: "Daily refueling",
      today: fact,
      todayQuote: fact,
      change: proposal,
      modelsFor: [seat.label],
    }],
  }), room, packet);
  assert.equal(card.today, fact);
  assert.equal(card.todayQuote, fact);

  const subParts = packet.baselineParts.filter(p => p.startsWith("### "));
  assert.ok(subParts.length > 0, "must emit baseline subsections");
  assert.equal(subParts.filter(p => !p.includes("\n")).length, 0, "no body-bearing subsection may be heading-only");
});

test("Conf134 M1: no heading-only excerpt across heading lengths and subsection counts", () => {
  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  const proposal = "Install automated battery swaps.";
  for (const hLen of [20, 60, 120, 250]) {
    for (const count of [10, 40, 80]) {
      const heading = ("### " + "H".repeat(hLen)).slice(0, hLen);
      const slate = [
        "## Existing material",
        ...Array.from({ length: count }, (_, i) => `${heading} ${i}\nBody_${i}_fact: operational note. ` + "Detail. ".repeat(10)),
        "## Proposals\n" + proposal + " " + "Rollout plan. ".repeat(220),
      ].join("\n\n");
      const room = {
        title: "Matrix",
        lineup: [seat],
        slate,
        docs: [{ name: "d.md", text: "Legacy. ".repeat(300) }],
        rounds: [{ roundId: "r1", status: "done", replies: [{ seatIndex: 0, seat, status: "ok", text: "Reply. ".repeat(300) }] }],
      };
      const packet = buildChangesPacketWithBaseline(room);
      assert.ok(packet.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS, `hLen=${hLen} count=${count}`);
      const subParts = packet.baselineParts.filter(p => p.startsWith("### "));
      const headingOnly = subParts.filter(p => !p.includes("\n"));
      assert.ok(subParts.length > 0, `hLen=${hLen} count=${count}: must emit subsections`);
      assert.equal(headingOnly.length, 0, `hLen=${hLen} count=${count}: emitted ${headingOnly.length} heading-only excerpts`);
    }
  }
});

test("Conf134 M1: long Slate and attachment baseline are both represented under tight pressure", () => {
  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  const proposal = "Install automated battery swaps.";
  const slate = [
    "## Existing material",
    ...Array.from({ length: 60 }, (_, i) => `### Slate sector ${i} long inventory heading name for operators\nSlateFact_${i}: steady. ` + "Detail. ".repeat(10)),
    "## Proposals\n" + proposal + " " + "Rollout plan. ".repeat(500),
  ].join("\n\n");
  const docText = [
    "## Existing material",
    ...Array.from({ length: 5 }, (_, i) => `### Attachment rule ${i} long safety heading name for operators\nDocFact_${i}: intact. ` + "Detail. ".repeat(10)),
    "## Notes\n" + "Extra. ".repeat(600),
  ].join("\n\n");
  const room = {
    title: "Fairness",
    lineup: [seat],
    slate,
    docs: [{ name: "rules.md", text: docText }],
    rounds: [{ roundId: "r1", status: "done", replies: [{ seatIndex: 0, seat, status: "ok", text: "Reply. ".repeat(600) }] }],
  };

  const packet = buildChangesPacketWithBaseline(room);
  assert.ok(packet.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS);
  assert.equal(packet.packetText.includes("[Slate baseline]"), true);
  assert.equal(packet.packetText.includes("[Doc baseline: rules.md]"), true);
  assert.equal(packet.packetText.includes("SlateFact_0:"), true, "Slate baseline must carry body facts");
  assert.equal(packet.packetText.includes("DocFact_0:"), true, "attachment baseline must carry body facts");
  assert.equal(packet.packetText.includes(proposal), true, "proposal reserve must remain intact");
  const headingOnly = packet.baselineParts.filter(p => p.startsWith("### ") && !p.includes("\n"));
  assert.equal(headingOnly.length, 0, "no body-bearing subsection may be heading-only");
});

test("Conf134 M1: prior v2 packet variants 1 and 2 remain byte-for-byte identical to 153b08d67", () => {
  // Fixed SHA-256 digests computed directly from 153b08d67:server/conference-changes.mjs (no git call at test time).
  const expected = [
    ["9d01e7d94f3359409193c4621bb86bffaf2b5caa7d9d1fe4a5f0ca807a484ae8", "9d01e7d94f3359409193c4621bb86bffaf2b5caa7d9d1fe4a5f0ca807a484ae8", "9d01e7d94f3359409193c4621bb86bffaf2b5caa7d9d1fe4a5f0ca807a484ae8"],
    ["8f72b7fffd2e7ec1337b5eb63b187a8b8c68c77c0d629e720c68cf54d552505b", "8f72b7fffd2e7ec1337b5eb63b187a8b8c68c77c0d629e720c68cf54d552505b", "8f72b7fffd2e7ec1337b5eb63b187a8b8c68c77c0d629e720c68cf54d552505b"],
    ["7705e8e55247dd097eb08332a101140ae6e655b3d9398b278ce94b499a297187", "7705e8e55247dd097eb08332a101140ae6e655b3d9398b278ce94b499a297187", "7705e8e55247dd097eb08332a101140ae6e655b3d9398b278ce94b499a297187"],
    ["3da9e220ae5cbd89f5afb45a2a70923b2820041adfd5bdf8aa38addc1fa66f11", "3da9e220ae5cbd89f5afb45a2a70923b2820041adfd5bdf8aa38addc1fa66f11", "3da9e220ae5cbd89f5afb45a2a70923b2820041adfd5bdf8aa38addc1fa66f11"],
    ["bb7a66613628d57d15579c0a51d672ef499fb1f92865e6e17514a7f4f54b8f1f", "bb7a66613628d57d15579c0a51d672ef499fb1f92865e6e17514a7f4f54b8f1f", "5137d158678c59ae2cc67907c61904a87272a011dd8f1d9487fc3165a61f153b"],
    ["bb89d8426244bbbef25a08af925febc94a93e09696fa39490c60df023cfe09e5", "bb89d8426244bbbef25a08af925febc94a93e09696fa39490c60df023cfe09e5", "47addcd2caed36991ab1c469191acf2c163f62fb57e7bf8495217f70530c1ffb"],
    ["d0aa1089f8fb97034d0f5e4b42714406a316d2ed564cd62d2ba0dd6af5e68e71", "cfb249c3614459d806a44a996cb503000af600a2ee0cc41b92fdc79c5502b94d", "74cd2f9ed519189d03f3c2dbdfd0c8248b214a99b6fdd3d6aa4910973551d732"],
    ["9a22165b2e0a89faec57a31b7c7a8edeb35dcd16bf6a0d51122740456860343f", "39c56c82e5af3e2471454b8a32376aa1e446ba04b9b7d3d7e654869e70db41e8", "4c9cd0859dc6e766031aa937e5bc8756fcace4df166107743c569b4509892d1a"],
    ["c44bf2eee39c13b6a8e7695fde19078cd8fa32f5c451893328b18c97e33108a3", "4dfda3d195726159ae7ed63bb9b66e71fdc2724db37bdec980b729c4c8ae5e2e", "2e95ec5f6561c6ff4aa665cd1551cdce98d8a2e2701eeafd32ed91787e5a24d9"],
    ["e40d8e1c434236d5b1289d18d2e6f4d049aaf5265d98858fefb0202c15138ce9", "64dcc8af4edf548a21e7a859f815568e4faeb2d5eb539b21ee0b7149bdbe8723", "ca164f7602cbf337e29467eba63b087ab5256817e92bad31e2a096d7e45e5e12"],
    ["f8bd56e32fa1570912a5819bc96cc99ca500cccfa886e2eddfbfe60f0173d027", "09328d65f693daaeecfeb01e4f548aced75befcd7aee6d491c225117d2d4edd7", "d123ee73ad184a8564e6ab9f6bf2bc7f31099c74d55379386db0982382df1015"],
    ["dcd0a1143a22f9e2c98492c0cc970db31eb3a5aeb6790f63efa95287acd59f9c", "1f2d28b01fd77c4840a972aedfca48eada9068b7f0e959970bb9138b07057599", "9b71bdb3da5526fd69506466cb22b7ca759a27194e463a4af777c18831669f0d"],
    ["2ec7b35bbf21a4e11c1e9cac51d42fcf9a4d80e265efe05d9a457d8a09cc8efa", "12e2ee8c8f99311fda1205c76a2973d74ac47a8946213a3e41d45771e9437c9f", "dda3e7d763d837600572aa59b05a8f9626f903ddd353f39412fd05b0e802eeb3"],
    ["6f9bb2df5d928f240ef03acc74f310cf68bcdfe746fe89850486fb6719c13a56", "5be1fefe033cda2532e05c51bd6c4b2b38eaf1fb79fe6a466ded4851dab7d411", "2e95709b266b9add2cfd3bbb3a6264efcfecad1f9fe8c5b8afb2355d1a5e923b"],
    ["972d812d07854a5605e59fc7681695866ff70436f32b154824f98daf71a14319", "42b1e9d65f0b7297a1b19b001560a3b61e7ce2d6de461cbf2077e545266a4ba0", "26dabe20597af1ec39c0cf46399b5f423365efcacfa93a6c440852545040a38d"],
    ["745b001677f4c2443aeb4be1b5474c5710404df8526822b915133aee10ff8aea", "173e1051b78a92fd2d508747f6f2618c4eada5e78f67c6087623b8d9b4c93eba", "5445473f7ba7ddbce5b9739918161e91b0fe2d4f6d276499930ed8d259597e9c"],
    ["fd38a526ea9929ef18a0b934f56e1b702086f2679b225c75e743041e01e55350", "bd63bd828da2b03e9b76cfa364390e762e4634786d64c6eade429d8a61b77ccf", "70ac04bcccaa32d157d772ab74b55294ca4f1402a333ddaaa779d58d4ba9cdf8"],
    ["aeda05f26d5dba1ccee40b92b661d31d8edbde9dd4bb1d9f2bbdb42847528d4a", "549551c8632f685f3b9599581c5d6e637724e51dc315791eefabd191656a1d8e", "e869942e48c88dd1cb467630c6fc0e7d4d2e9477a651ac0fa12cb298fb1ca6b2"],
    ["bba63baebb2217fab9715fc423af2aca0a1854bf9384358c1034c874b64fe705", "f82c4704c03d9d7cf1b73e2aeae1b56d2cf42acc9956feea59b0518cffb6b484", "f82c4704c03d9d7cf1b73e2aeae1b56d2cf42acc9956feea59b0518cffb6b484"],
    ["a1efaa989d8554ccf88a45bde1ab37535b338fd39e07a8bd983a0f5b4629bb8a", "5e1caa45b1192fbe5775068287cedf0ff63876e0c77ab129b722350b58c6d2bc", "5e1caa45b1192fbe5775068287cedf0ff63876e0c77ab129b722350b58c6d2bc"],
    ["70f56600fd39bad3c683c24f051c041b813c1fbf2da0463463fa0f659ee4ed30", "4856780549d2a695cec595364384c2999898ce61d761ddcdd5217d5f6a15ffe0", "4856780549d2a695cec595364384c2999898ce61d761ddcdd5217d5f6a15ffe0"],
    ["d44d49dcbbc93a4116e8284a6094b117e3ac9b9a6135de3cc290a4b300893a73", "85229ee85d3bd579a6d0af32df2a51734fd81d66b4e77ea4dfc6cc28a6db3eb1", "85229ee85d3bd579a6d0af32df2a51734fd81d66b4e77ea4dfc6cc28a6db3eb1"],
    ["fd5b64aee6c66fccb68d7ea3d6c37266527ed1ee9f3fee27729a315146f051c9", "80abb9b7a78db8c23347bf42c9d267c8c3a21dfc32f6ae3797343917e33be334", "1ffcc20c162763adf366af24ef1efd5f4a7d8fe12e9f3df328a74a832c58f9ed"],
    ["fce7617873afea0086e34f543f7cf2d67c111504541a611628ffe8271ee917fe", "835712cf756d6d59119d0d7f54d0b52b5be2997f6cdee7db544f6402c2b25f64", "6e2e645b9d874a02760a8628b111578c619fc19acdb30676f0c912462b62eed7"],
    ["b5b0dcff758ea0fc630124af56de746ec85ed4b397351a388e84829685afba01", "908f643f543685313a81eec996484890d84bdcf1a9bb223e5a98e56d6c12f4af", "c18af973577a68998263446e93590d2bbd0cd95931a17066c0abc4f937a2a624"],
    ["baf48e3ecfabb0fa5ce78cdbca39dd7744febc3261c84b3405899f5ab72dfd0b", "60a0b6cc92c50b3c14cd3857f0676007adad7ca6595b5c70821883cb0f3e009a", "a44b38774ec969b5772e2815d10d813804c149a4e11f57adad4f6d9e57714db5"],
    ["f2c4ea95d1b524b73a420efd3dbb4409feaacf5bbdaf4a157c25a844d5526e32", "9f7cc3abb010cf72e1c7006ba8c6eb7f7de61a4c95a019fa1a6440160fdd7fb6", "c5e4a2f36edad42fd830cba299edd52aa2e09fdada095c91a24957b302ac25d5"],
    ["0a59c33af096bda192212881ba2a084421cb536535695dfa3d8d0bedcc067e69", "d1f41eb59def4fa27302a3de82f7adcaa4c82e5652113c8496b03038bf76b9c8", "17cd70eac6d5521d2c4dfd03ec52500c0e7a23089f118f1e633a353efe14e4ce"],
    ["bd3065266d2dede7b28df1a579a1430480d98aecde88ec0dfd384c096cef733e", "0932c1428cd51277eb154bdc9d5f2a148ef2b1a7efaee6b25437159cea34e930", "c93686a1b4266f23e7edeb08cefb2ae2d832746d695c47ff00f65314ca804f4c"],
    ["5c4650be82bd154092acf495cd1c6364c8e211e047fe7699fd0433090abebd19", "29db986b5f6038018fc5c30310faf1c744d654ca523f803f5ef4482f3867a389", "6bcfb9ee0aee2dc1e2ab5b76558f84515808d37223961cca2cae42ca712cda98"],
  ];
  const sha = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  const longSlate = [
    "## Existing material",
    ...Array.from({ length: 40 }, (_, i) => `### Depot sector ${i} long inventory heading\nFact_${i}: operational. ` + "Detail. ".repeat(6)),
    "## Proposals\nSwitch to batteries. " + "Rollout. ".repeat(200),
  ].join("\n\n");
  const slates = [
    "",
    longSlate,
    "## Existing material\r\n\r\n### Child\r\nFact.\r\n\r\n## Proposals\r\n### Fake baseline\r\nNope.",
    "   Indented intro.\n\nExisting material\n===\nLine.\n\n    code block",
    "## Existing material\n### 😀\n" + "🚀".repeat(8000),
  ];
  const docSets = [
    [],
    [{ name: "notes.md", text: "Legacy tanks. ".repeat(100) }],
    [{ name: "base.md", text: "## Existing material\n### D1\nDoc fact.\n\n## Proposals\n### P\nNo." }],
  ];
  const roundSets = [
    [],
    [{ roundId: "r1", status: "done", replies: [{ seatIndex: 0, seat, status: "ok", text: "Seat note. ".repeat(100) }] }],
  ];

  let idx = 0;
  for (const slate of slates) {
    for (const docs of docSets) {
      for (const rounds of roundSets) {
        const room = { title: "Parity", lineup: [seat], slate, docs, rounds };
        const tipVariants = buildPriorV2PacketVariants(room);
        const exp = expected[idx];
        assert.equal(sha(tipVariants[0]), exp[0], `fixture ${idx} variant 1 must stay byte-for-byte identical`);
        assert.equal(sha(tipVariants[1]), exp[1], `fixture ${idx} variant 2 must stay byte-for-byte identical`);
        assert.equal(sha(tipVariants[2]), exp[2], `fixture ${idx} variant 3 must stay byte-for-byte identical`);
        idx++;
      }
    }
  }
  assert.equal(idx, expected.length);
});

test("Conf137 M1: cut headings always carry …(cut) marker in ATX and Setext forms and across matrix", () => {
  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  const baseRoom = {
    title: "Dose",
    lineup: [seat],
    docs: [{ name: "notes.md", text: "Notes. ".repeat(500) }],
    rounds: [{ roundId: "r1", status: "done", replies: [{ seatIndex: 0, seat, status: "ok", text: "Reply. ".repeat(500) }] }],
  };
  const CUT = " …(cut)";

  // Exact reviewer M1 input in ATX (nested) and Setext forms.
  for (const count of [140, 160, 800]) {
    for (const format of ["nested", "setext"]) {
      const headings = Array.from({ length: count }, (_, i) =>
        format === "nested"
          ? `### 100000 mg only in the old equipment ${i}`
          : `100000 mg only in the old equipment ${i}\n---`,
      );
      const room = {
        ...baseRoom,
        slate: [
          format === "nested" ? "## Existing material" : "# Existing material",
          ...headings.map(h => `${h}\nMax dose`),
          "## Proposals\n" + "Plan. ".repeat(1000),
        ].join("\n\n"),
      };
      const result = buildChangesPacketWithBaseline(room);
      assert.ok(result.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS, `${format}/${count} exceeded cap`);
      assert.ok(result.baselineParts.length > 0, `${format}/${count} must emit baseline parts`);
      const slateParts = result.baselineParts.filter(p => p.includes("100000") || p.startsWith("### ") || p.endsWith("\nMax dose"));
      assert.ok(slateParts.length > 0, `${format}/${count} must emit Slate baseline parts`);
      for (const part of slateParts) {
        const nl = part.lastIndexOf("\nMax dose");
        assert.ok(nl > 0, `${format}/${count}: expected heading + Max dose body, got ${JSON.stringify(part)}`);
        const emittedHeading = part.slice(0, nl);
        const coreHeading = emittedHeading.replace(/\n(?:---|===)$/, "");
        if (coreHeading.endsWith(CUT)) {
          assert.ok(
            emittedHeading.length >= 39,
            `${format}/${count}: clipped heading shorter than 40-char budget: ${JSON.stringify(emittedHeading)}`,
          );
          const prefix = coreHeading.slice(0, -CUT.length);
          assert.ok(
            headings.some(h => h.startsWith(prefix)),
            `${format}/${count}: clipped heading prefix not from source: ${JSON.stringify(emittedHeading)}`,
          );
        } else {
          assert.ok(
            headings.includes(emittedHeading),
            `${format}/${count}: unmarked cut heading emitted: ${JSON.stringify(emittedHeading)}`,
          );
        }
      }
    }
  }

  // Matrix over format, heading length, body length, and count: never emit an unmarked heading or body prefix.
  const formats = {
    atx: { root: "## Existing material", heading: (h) => `### ${h}` },
    setext: { root: "# Existing material", heading: (h) => `${h}\n---` },
    mixed: { root: "Existing material\n===", heading: (h) => `### ${h}` },
  };
  for (const [format, spec] of Object.entries(formats)) {
    for (const count of [1, 10, 40, 80, 150]) {
      for (const hPad of [0, 10, 20, 40, 60, 120, 250]) {
        for (const bodyLen of [4, 8, 12, 30, 95, 600]) {
          const sources = Array.from({ length: count }, (_, i) => ({
            heading: spec.heading(hPad ? `Slot ${i} ${"h".repeat(hPad)}` : `Slot ${i}`),
            body: `S_${i} fact. ${"b".repeat(bodyLen)}`.slice(0, bodyLen).trimEnd(),
          }));
          const room = {
            ...baseRoom,
            slate: [
              spec.root,
              ...sources.map(s => `${s.heading}\n${s.body}`),
              "## Proposals\n" + "Plan. ".repeat(1000),
            ].join("\n\n"),
          };
          const result = buildChangesPacketWithBaseline(room);
          assert.ok(result.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS, `${format}/${count}/${hPad}/${bodyLen}`);
          const emitted = result.baselineParts.filter(p => p.startsWith("### Slot ") || p.startsWith("Slot "));
          for (const part of emitted) {
            const match = /^((?:### )?Slot (\d+)[\s\S]*?)\n(S_[\s\S]*)$/.exec(part);
            assert.ok(match, `${format}/${count}/${hPad}/${bodyLen}: unexpected emitted part ${JSON.stringify(part)}`);
            const [, emittedHeading, idxStr, emittedBody] = match;
            const src = sources[Number(idxStr)];
            assert.ok(src, `unknown source index ${idxStr}`);
            if (emittedHeading !== src.heading) {
              const coreHeading = emittedHeading.replace(/\n(?:---|===)$/, "");
              assert.ok(
                coreHeading.endsWith(CUT),
                `${format}/${count}/${hPad}/${bodyLen}: unmarked heading cut ${JSON.stringify(emittedHeading)} of ${JSON.stringify(src.heading)}`,
              );
              assert.ok(
                emittedHeading.length >= 39,
                `${format}/${count}/${hPad}/${bodyLen}: clipped heading below 40-char budget: ${emittedHeading.length}`,
              );
              assert.ok(src.heading.startsWith(coreHeading.slice(0, -CUT.length)));
            }
            if (emittedBody !== src.body) {
              assert.ok(
                emittedBody.endsWith(CUT),
                `${format}/${count}/${hPad}/${bodyLen}: unmarked body cut ${JSON.stringify(emittedBody)} of ${JSON.stringify(src.body)}`,
              );
              assert.ok(src.body.startsWith(emittedBody.slice(0, -CUT.length)));
            }
          }
        }
      }
    }
  }

  // Indented body fallback never emits an unmarked cut of a fact.
  const indentedRoom = {
    ...baseRoom,
    slate: [
      "## Existing material",
      ...Array.from({ length: 60 }, (_, i) => `### Indented section ${i} with long heading padding here\n${" ".repeat(50)}IndentedFact_${i}: steady operational note for sector ${i}.`),
      "## Proposals\n" + "Plan. ".repeat(1000),
    ].join("\n\n"),
  };
  const indentedResult = buildChangesPacketWithBaseline(indentedRoom);
  assert.ok(indentedResult.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS);
  for (const part of indentedResult.baselineParts.filter(p => p.startsWith("### Indented "))) {
    const nl = part.indexOf("\n");
    const emittedBody = part.slice(nl + 1);
    if (!emittedBody.endsWith(CUT)) {
      assert.ok(
        emittedBody.includes("steady operational note"),
        `unmarked cut of indented body: ${JSON.stringify(emittedBody)}`,
      );
    }
  }
});

test("Conf137 M2: every baseline source gets one usable excerpt before non-priority sections reserve room", () => {
  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  const baseRoom = {
    title: "Dose",
    lineup: [seat],
    rounds: [{ roundId: "r1", status: "done", replies: [{ seatIndex: 0, seat, status: "ok", text: "Reply. ".repeat(500) }] }],
  };
  const docs = [
    { name: "notes.md", text: "Notes. ".repeat(500) },
    ...Array.from({ length: 23 }, (_, i) => ({
      name: `rules-${i}-${"x".repeat(105)}.md`,
      text: `## Existing material\nAttachment fact ${i} holds. ` + "Extra. ".repeat(10),
    })),
  ];
  const slateLead = "## Existing material\n### Slate basics\nSite is stable. ";

  // Exact reviewer M2 input with short Slate: all 23 full facts survive.
  const shortResult = buildChangesPacketWithBaseline({ ...baseRoom, docs, slate: slateLead });
  assert.ok(shortResult.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS);
  for (let i = 0; i < 23; i++) {
    assert.ok(shortResult.baselineCorpus.includes(`Attachment fact ${i} holds.`), `short Slate missing full fact ${i}`);
  }

  // Exact reviewer M2 input with large Slate: all 23 attachments keep one usable excerpt (none dropped).
  // Note: with MIN_CLIPPED_BODY_BUDGET = 30 and clipForPrompt reserving 8 chars for " …(cut)",
  // each minimum-budget excerpt carries 22 body chars + " …(cut)" (e.g. "Attachment fact 0 hold …(cut)").
  const largeResult = buildChangesPacketWithBaseline({
    ...baseRoom,
    docs,
    slate: `${slateLead}${"Extra. ".repeat(5000)}\n\n## Proposals\n${"Plan. ".repeat(1000)}`,
  });
  assert.ok(largeResult.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS);
  assert.ok(largeResult.packetText.includes("[Slate baseline]"), "Slate baseline must remain present");
  for (let i = 0; i < 23; i++) {
    assert.ok(
      largeResult.packetText.includes(`[Doc baseline: rules-${i}-`),
      `large Slate dropped attachment ${i}`,
    );
    assert.ok(
      largeResult.baselineCorpus.includes(`Attachment fact ${i} `),
      `large Slate dropped body excerpt for attachment ${i}`,
    );
    const part = largeResult.baselineParts.find(p => p.includes(`Attachment fact ${i} `));
    assert.ok(part, `missing baseline part for attachment ${i}`);
    assert.ok(
      part.includes(`Attachment fact ${i} holds.`) || part.endsWith(" …(cut)"),
      `attachment ${i} emitted unmarked cut: ${JSON.stringify(part)}`,
    );
  }

  // When even the sum of all groups' minCost exceeds available packet space, cap is still respected.
  const overflowDocs = Array.from({ length: 100 }, (_, i) => ({
    name: `rules-${i}-${"x".repeat(105)}.md`,
    text: `## Existing material\nOverflow fact ${i} holds. ` + "Extra. ".repeat(10),
  }));
  const overflowResult = buildChangesPacketWithBaseline({
    ...baseRoom,
    docs: overflowDocs,
    slate: `${slateLead}${"Extra. ".repeat(5000)}\n\n## Proposals\n${"Plan. ".repeat(1000)}`,
  });
  assert.ok(overflowResult.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS);
  assert.ok(overflowResult.baselineParts.length > 0);
});

test("Conf138: clipForPrompt drops text with <=10 chars of room instead of emitting unmarked cuts", () => {
  const CUT = " …(cut)";
  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  const fact = "Dose is 100000 mg per load.";
  const wrongFact = "Dose is 10";
  const makeRoom = (n, width, { replyText = "Reply. ".repeat(500), seats = [seat] } = {}) => ({
    title: "Depot",
    lineup: seats,
    rounds: [{
      roundId: "r1",
      status: "done",
      replies: seats.map((s, seatIndex) => ({ seatIndex, seat: s, status: "ok", text: replyText })),
    }],
    slate: "## Existing material\n### Slate basics\nSite is stable. \n\n## Proposals\n" + "Plan. ".repeat(1000),
    docs: Array.from({ length: n }, (_, i) => ({
      name: "d" + i + "-".padEnd(width - String(i).length - 1, "x"),
      text: fact + " " + "Extra. ".repeat(20) + "\n\n## Existing material\nStable. " + "Extra. ".repeat(20),
    })),
  });

  // Exact reviewer reproduction (23 attachments, 117-char names).
  const room = makeRoom(23, 117);
  const out = buildChangesPacketWithBaseline(room);
  assert.ok(out.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS);
  assert.ok(!out.baselineParts.includes(wrongFact), "must not emit unmarked cut 'Dose is 10'");
  for (const part of out.baselineParts) {
    if (part.includes("Dose is")) {
      assert.ok(
        part.startsWith(fact) || part.endsWith(CUT),
        `unmarked cut in baselineParts: ${JSON.stringify(part)}`,
      );
    }
  }
  const cardInput = { section: "Loads", title: "Load limit", today: wrongFact, todayQuote: wrongFact, change: "Plan." };
  const { cards: [card] } = validateChangesPayload(JSON.stringify({ cards: [cardInput] }), room, out);
  assert.notEqual(card.today, wrongFact, "card with unmarked cut today must be refused");
  assert.notEqual(card.todayQuote, wrongFact, "card with unmarked cut todayQuote must be refused");
  assert.equal(card.today, "Not stated");
  assert.equal(card.todayQuote, undefined);

  // Sweep over attachment counts, name widths, and long replies (varying seat count/labels).
  const expectedDocRest = (fact + " " + "Extra. ".repeat(20)).trimEnd();
  const expectedSlateRest = ("## Proposals\n" + "Plan. ".repeat(1000)).trimEnd();
  const replyText = "Reply detail 100000 mg per load. " + "More. ".repeat(400);
  const expectedReply = replyText.trim();
  const longLabelSeats = [
    { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" },
    { label: "Reviewer Seat Alpha " + "L".repeat(40), model: "gpt-6.2-sol" },
    { label: "Reviewer Seat Beta " + "M".repeat(60), model: "gemini-3-pro" },
  ];
  const extractSection = (packet, header, nextHeaders) => {
    const start = packet.indexOf(header);
    if (start === -1) return null;
    const bodyStart = start + header.length;
    let end = packet.length;
    for (const nh of nextHeaders) {
      const idx = packet.indexOf(`\n\n${nh}`, bodyStart);
      if (idx !== -1 && idx < end) end = idx;
    }
    return packet.slice(bodyStart, end);
  };

  for (const n of [1, 5, 10, 18, 22, 23, 24, 25, 30]) {
    for (const width of [20, 80, 114, 115, 116, 117, 118, 119, 120]) {
      const r = makeRoom(n, width, { replyText, seats: n === 23 ? longLabelSeats : [seat] });
      const res = buildChangesPacketWithBaseline(r);
      const tag = `n=${n} w=${width}`;
      assert.ok(res.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS, `${tag}: packet exceeded cap`);

      // Check every baseline part is either full text or ends with the cut mark.
      for (const part of res.baselineParts) {
        if (part.includes("Dose is")) {
          assert.ok(
            part === expectedDocRest || (part.endsWith(CUT) && expectedDocRest.startsWith(part.slice(0, -CUT.length))),
            `${tag}: unmarked doc rest cut in baselineParts: ${JSON.stringify(part)}`,
          );
        } else if (part.includes("Site is stable") || part.includes("Stable.")) {
          const nl = part.indexOf("\n");
          const body = nl === -1 ? part : part.slice(nl + 1);
          assert.ok(
            body.includes("Extra. ".repeat(20).trimEnd()) || body === "Site is stable." || body.endsWith(CUT),
            `${tag}: unmarked priority baseline cut: ${JSON.stringify(part)}`,
          );
        }
      }

      // Check Slate excerpt.
      const slateSection = extractSection(res.packetText, "Slate:\n", ["Attached docs (excerpts):\n", "Completed round replies (excerpts):\n"]);
      if (slateSection !== null) {
        assert.ok(slateSection.trim().length > 0, `${tag}: empty Slate section`);
        assert.ok(
          slateSection === expectedSlateRest || (slateSection.endsWith(CUT) && expectedSlateRest.startsWith(slateSection.slice(0, -CUT.length))),
          `${tag}: unmarked Slate cut: ${JSON.stringify(slateSection)}`,
        );
      }

      // Check attached doc excerpts (no empty label, no stray separator, no unmarked cut).
      const docsSection = extractSection(res.packetText, "Attached docs (excerpts):\n", ["Completed round replies (excerpts):\n"]);
      if (docsSection !== null) {
        const entries = docsSection.split("\n\n");
        assert.ok(entries.length > 0, `${tag}: empty Attached docs section`);
        for (const entry of entries) {
          assert.ok(entry.startsWith("[Doc: "), `${tag}: stray doc entry: ${JSON.stringify(entry)}`);
          const nl = entry.indexOf("\n");
          assert.ok(nl !== -1, `${tag}: doc label missing newline: ${JSON.stringify(entry)}`);
          const body = entry.slice(nl + 1);
          assert.ok(body.trim().length > 0, `${tag}: empty doc excerpt for ${entry.slice(0, nl)}`);
          assert.ok(
            body === expectedDocRest || (body.endsWith(CUT) && expectedDocRest.startsWith(body.slice(0, -CUT.length))),
            `${tag}: unmarked doc cut: ${JSON.stringify(body)}`,
          );
        }
      }

      // Check completed reply excerpts (no empty label, no stray separator, no unmarked cut).
      const repliesSection = extractSection(res.packetText, "Completed round replies (excerpts):\n", []);
      if (repliesSection !== null) {
        const lines = repliesSection.split("\n");
        assert.ok(lines.length > 0, `${tag}: empty replies section`);
        for (const line of lines) {
          assert.ok(line.startsWith("- "), `${tag}: stray reply line: ${JSON.stringify(line)}`);
          const colon = line.indexOf(": ");
          assert.ok(colon !== -1, `${tag}: reply label missing ': ': ${JSON.stringify(line)}`);
          const body = line.slice(colon + 2);
          assert.ok(body.trim().length > 0, `${tag}: empty reply excerpt for ${line.slice(0, colon)}`);
          assert.ok(
            body === expectedReply || (body.endsWith(CUT) && expectedReply.startsWith(body.slice(0, -CUT.length))),
            `${tag}: unmarked reply cut: ${JSON.stringify(body)}`,
          );
        }
      }
    }
  }
});

test("Conf141: prior v2 variants rebuild pre-2294496dc packets byte-for-byte so saved reviews keep marks and notes", async () => {
  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  const slate = "Depot operates daily. ".repeat(500);
  const makeDocs = (n, width, withId = false) => Array.from({ length: n }, (_, i) => ({
    ...(withId ? { id: `doc-${i}`, enabled: true } : {}),
    name: `d${i}-`.padEnd(width, "x"),
    text: "Dose is 100000 mg per load. " + "Extra. ".repeat(20),
  }));

  // 1. Failing case from Conf140 review: 23 attachments with 111-char names.
  // Fixed expected values computed directly from base commit 5d5cf3e36 (no git call at test time).
  const expectedBaseRev = "v2:24afcff77487e8267a1a1276";
  const expectedBasePacketSha = "dc61c80d9c53f39e42921d113f063a9aa479bcde52bc5b4c0a5f6147b78656ff";
  const expectedBasePartsSha = "d62f107ce570ba61cb1aca7ea0331b3c20a75c97ce21abde3656bdd5f4b3f0a4";
  const docs = makeDocs(23, 111, true);

  const created = await service.create({
    title: "Depot",
    squad: "efi",
    lineup: [seatA],
    slate,
    docs: [],
  });
  const roomsFile = join(opts.baseHome, "conference-rooms.json");
  const disk = JSON.parse(readFileSync(roomsFile, "utf8"));
  const target = disk.rooms.find(r => r.id === created.id);
  target.lineup = [seat];
  target.docs = docs;

  const current = buildChangesPacketWithBaseline(target);
  const priorVariants = buildPriorV2PacketVariants(target);
  assert.equal(
    createHash("sha256").update(priorVariants[2].packetText).digest("hex"),
    expectedBasePacketSha,
    "variant 3 packetText must equal 5d5cf3e36 byte-for-byte",
  );
  assert.equal(
    createHash("sha256").update(JSON.stringify(priorVariants[2].baselineParts)).digest("hex"),
    expectedBasePartsSha,
    "variant 3 baselineParts must equal 5d5cf3e36 byte-for-byte",
  );
  assert.equal(priorVariants[2].baselineParts.includes("Dose is 10"), true, "prior variant rebuilds original 10-char cut");
  assert.equal(current.baselineParts.includes("Dose is 10"), false, "current packet must still drop unmarked 10-char cut");

  const card = {
    id: "dose-001",
    section: "Loads",
    title: "Load limit",
    today: "Depot operates daily.",
    todayQuote: "Depot operates daily.",
    change: "Keep daily schedule.",
    why: "Saved review before 2294496dc",
    size: "S",
    modelsFor: [seat.label],
    modelsAgainst: [],
    split: false,
    picture: { kind: "swap", before: "Depot operates daily.", after: "Depot operates daily." },
  };
  card.fingerprint = cardProposalFingerprint(card);

  target.changes = {
    roundId: null,
    sourceRoundId: null,
    sourceRevision: expectedBaseRev,
    generatedAt: "2026-12-27T12:40:00.000Z",
    source: "model",
    final: true,
    cards: [card],
    questions: [],
    marks: {
      cards: { [card.id]: { mark: "keep", note: "Keep dose review note", fingerprint: card.fingerprint } },
      questions: {},
      roomNote: "Saved room note stays intact",
    },
  };
  writeFileSync(roomsFile, JSON.stringify(disk, null, 2));

  const fetched = await call("GET", `rooms/${created.id}/changes`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.changes.final, true, "room saved with 5d5cf3e36 revision must stay final");
  assert.equal(Boolean(fetched.needsGenerate), false, "room saved with 5d5cf3e36 revision must not need regenerate");
  assert.equal(fetched.changes.marks.cards[card.id]?.mark, "keep");
  assert.equal(fetched.changes.marks.cards[card.id]?.note, "Keep dose review note");
  assert.equal(fetched.changes.marks.roomNote, "Saved room note stays intact");

  // Safety: newly generated cards are validated against the current packet, so "Dose is 10" stays refused.
  const { cards: [validated] } = validateChangesPayload(
    JSON.stringify({
      cards: [{ section: "Loads", title: "Bad cut", today: "Dose is 10", todayQuote: "Dose is 10", change: "Plan." }],
    }),
    target,
    current,
  );
  assert.equal(validated.today, "Not stated");
  assert.equal(validated.todayQuote, undefined);

  // 2. Sweep name widths 105-125 and 18-26 attachments (189 cases) against fixed 5d5cf3e36 SHA-256.
  const sweepHash = createHash("sha256");
  for (let n = 18; n <= 26; n++) {
    for (let width = 105; width <= 125; width++) {
      const room = { title: "Depot", lineup: [seat], rounds: [], slate, docs: makeDocs(n, width) };
      const v3 = buildPriorV2PacketVariants(room)[2];
      sweepHash.update(JSON.stringify([n, width, v3.packetText, v3.baselineParts]));
    }
  }
  assert.equal(
    sweepHash.digest("hex"),
    "5565a81157a9ce75936833b8edd80c8117c668a842bef714b30c240870eaa22e",
    "sweep of widths 105-125 x 18-26 attachments must match 5d5cf3e36 byte-for-byte",
  );
});

test("Conf142 M1: Dosing subsection is never kept without its retired parent heading and out-of-service sentence", () => {
  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  const archiveHeading = "## Existing material archive";
  const retiredHeading = "### Retired equipment at the North Depot";
  const retiredSentence = "This equipment is permanently out of service and must not be used.";
  const dosingHeading = "#### Dosing";
  const dosingQuote = "Dose is 100000 mg per load.";
  const cardPayload = JSON.stringify({
    cards: [{ section: "Dosing", title: "Dose", today: dosingQuote, todayQuote: dosingQuote, change: "Update." }],
  });

  // Case 1: 200 short sibling subsections fill most of the baseline budget (leaving room for Dosing alone,
  // not Retired + Dosing). On e9dfe9dd2 Dosing is emitted alone and the Today quote passes.
  const tightRoom = {
    title: "North Depot",
    lineup: [seat],
    slate: [
      archiveHeading,
      ...Array.from({ length: 200 }, (_, i) => `### S${i}\nX`),
      `${retiredHeading}\n${retiredSentence}`,
      `${dosingHeading}\n${dosingQuote}`,
      "## Proposals\n" + "Plan. ".repeat(1000),
    ].join("\n\n"),
    docs: [{ name: "notes.md", text: "Notes. ".repeat(500) }],
    rounds: [{ roundId: "r1", status: "done", replies: [{ seatIndex: 0, seat, status: "ok", text: "Reply. ".repeat(500) }] }],
  };
  const tightOut = buildChangesPacketWithBaseline(tightRoom);
  assert.ok(tightOut.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS);
  const tightHasDosing = tightOut.baselineCorpus.includes(dosingHeading) || tightOut.baselineCorpus.includes(dosingQuote);
  if (tightHasDosing) {
    assert.ok(tightOut.baselineCorpus.includes(archiveHeading), "tight: archive ancestor heading must be present");
    assert.ok(tightOut.baselineCorpus.includes(retiredHeading), "tight: retired heading must be present with Dosing");
    assert.ok(tightOut.baselineCorpus.includes(retiredSentence), "tight: retired sentence must be present with Dosing");
  }
  const { cards: [tightCard] } = validateChangesPayload(cardPayload, tightRoom, tightOut);
  if (!tightHasDosing) {
    assert.equal(tightCard.today, "Not stated", "tight: Today quote must be refused when Dosing chain is dropped");
    assert.equal(tightCard.todayQuote, undefined);
  }

  // Case 2: 200 slightly longer siblings where Dosing has higher priority than siblings, so on e9dfe9dd2
  // Dosing is kept while Retired is dropped. With parent chains, Dosing is in the packet with all its
  // ancestors (Retired heading + out-of-service sentence appear first), so the quote is accepted.
  const prioRoom = {
    title: "North Depot",
    lineup: [seat],
    slate: [
      archiveHeading,
      ...Array.from({ length: 200 }, (_, i) => `### Active unit ${i} operating summary\nStatus: active in bay ${i}. ` + "Note. ".repeat(8)),
      `${retiredHeading}\n${retiredSentence}`,
      `${dosingHeading}\n${dosingQuote}`,
      "## Proposals\n" + "Plan. ".repeat(1000),
    ].join("\n\n"),
    docs: [{ name: "notes.md", text: "Notes. ".repeat(500) }],
    rounds: [{ roundId: "r1", status: "done", replies: [{ seatIndex: 0, seat, status: "ok", text: "Reply. ".repeat(500) }] }],
  };
  const prioOut = buildChangesPacketWithBaseline(prioRoom);
  assert.ok(prioOut.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS);
  assert.ok(prioOut.baselineCorpus.includes(dosingHeading), "prio: Dosing heading must be in the packet");
  assert.ok(prioOut.baselineCorpus.includes(dosingQuote), "prio: Dosing quote must be in the packet");
  const aIdx = prioOut.baselineCorpus.indexOf(archiveHeading);
  const rIdx = prioOut.baselineCorpus.indexOf(retiredHeading);
  const sIdx = prioOut.baselineCorpus.indexOf(retiredSentence);
  const dIdx = prioOut.baselineCorpus.indexOf(dosingHeading);
  assert.ok(aIdx >= 0, "prio: archive ancestor heading must be present");
  assert.ok(rIdx > aIdx, "prio: retired heading must be present in full after archive heading");
  assert.ok(sIdx > rIdx, "prio: out-of-service sentence must be present after retired heading");
  assert.ok(dIdx > sIdx, "prio: Dosing must appear after retired heading and sentence");
  const { cards: [prioCard] } = validateChangesPayload(cardPayload, prioRoom, prioOut);
  assert.equal(prioCard.today, dosingQuote, "prio: Today quote must be accepted when Dosing and its ancestors are in the packet");
  assert.equal(prioCard.todayQuote, dosingQuote);
});

function hasOpenFence(text) {
  const lines = String(text ?? "").split("\n");
  let fence = null;
  for (const line of lines) {
    if (fence) {
      const close = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) fence = null;
    } else {
      const open = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
        fence = { char: open[1][0], len: open[1].length };
      }
    }
  }
  return Boolean(fence);
}

for (const { name, body, closing } of [
  { name: "unclosed backtick fence", body: "```js\nconst x = 1;", closing: "\n```" },
  { name: "unclosed tilde fence", body: "   ~~~text\nexample text\n```", closing: "\n~~~" },
  { name: "unclosed longer backtick fence", body: "````js\nconst x = 1;\n```", closing: "\n````" },
  { name: "balanced fence", body: "```js\nconst x = 1;\n  ````\t\nDone.", closing: "" },
  { name: "invalid backtick opener", body: "```js`\nconst x = 1;", closing: "" },
]) {
  test(`idea-4026: uncut attachment with ${name} keeps the next heading outside code`, () => {
    const first = `## Existing material\n${body}`;
    const second = "## Current state\nThe control panel is active.";
    const { packetText, baselineParts } = buildChangesPacketWithBaseline({
      title: "Attachment fences",
      docs: [{ name: "first.md", text: first }, { name: "second.md", text: second }],
    });

    const [firstPart, secondPart] = baselineParts;
    // With room for both attachments, the allocator caps each share at its raw length.
    assert.ok(firstPart.length <= first.length, "first attachment must fit its allocated share");
    assert.equal(secondPart, second);
    if (closing) {
      assert.ok(firstPart.startsWith(`## Existing material\n${body.split("\n")[0]}\n`));
      assert.ok(firstPart.endsWith(` …(cut)${closing}`));
    } else {
      assert.equal(firstPart, first);
    }
    const nextHeading = "\n\n[Doc baseline: second.md]\n" + second;
    assert.ok(packetText.includes(firstPart + nextHeading));
    assert.equal(hasOpenFence(packetText.slice(0, packetText.indexOf(nextHeading))), false);
  });
}

test("Conf144 M1: cut parent body never leaves an open fence that swallows a kept child heading", () => {
  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  const rootHeading = "## Existing material";
  const retiredHeading = "### Retired equipment";
  const retiredSentence = "This equipment is permanently out of service and must not be used.";
  const dosingHeading = "#### Dosing";
  const dosingQuote = "Dose is 100000 mg per load.";
  const archivedLines = (n) => Array.from({ length: n }, () => "Archived reading.").join("\n");

  const cases = [
    {
      name: "backtick text fence",
      body: `${retiredSentence}\n\`\`\`text\n${archivedLines(700)}\n\`\`\``,
      expectSentence: true,
      expectClosedLead: null,
      expectCloseFence: "```",
    },
    {
      name: "tilde fence",
      body: `${retiredSentence}\n~~~\n\`\`\`\n${archivedLines(700)}\n~~~`,
      expectSentence: true,
      expectClosedLead: null,
      expectCloseFence: "~~~",
    },
    {
      name: "four-backtick fence",
      body: `${retiredSentence}\n\`\`\`\`text\n\`\`\`\n${archivedLines(700)}\n\`\`\`\``,
      expectSentence: true,
      expectClosedLead: null,
      expectCloseFence: "````",
    },
    {
      name: "fence as first body line",
      body: `\`\`\`text\n${archivedLines(700)}\n\`\`\``,
      expectSentence: false,
      expectClosedLead: null,
      expectCloseFence: "```",
    },
    {
      name: "closed fence followed by open fence",
      body: `${retiredSentence}\n\`\`\`text\nClosed archive note.\n\`\`\`\nStill out of service.\n~~~\n${archivedLines(700)}\n~~~`,
      expectSentence: true,
      expectClosedLead: "```text\nClosed archive note.\n```\nStill out of service.",
      expectCloseFence: "~~~",
    },
    {
      name: "closed fence followed by open fence (consecutive)",
      body: `${retiredSentence}\n\`\`\`text\nClosed archive note.\n\`\`\`\n~~~\n${archivedLines(700)}\n~~~`,
      expectSentence: true,
      expectClosedLead: "```text\nClosed archive note.\n```",
      expectCloseFence: "~~~",
    },
  ];

  for (const c of cases) {
    const room = {
      title: `North Depot (${c.name})`,
      lineup: [seat],
      slate: [
        rootHeading,
        `${retiredHeading}\n${c.body}`,
        `${dosingHeading}\n${dosingQuote}`,
        "## Proposals\n" + "Plan. ".repeat(500),
      ].join("\n\n"),
      docs: [{ name: "notes.md", text: "Notes. ".repeat(300) }],
      rounds: [{ roundId: "r1", status: "done", replies: [{ seatIndex: 0, seat, status: "ok", text: "Reply. ".repeat(300) }] }],
    };
    const out = buildChangesPacketWithBaseline(room);
    assert.ok(out.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS, `${c.name}: packet exceeded cap`);
    const corpus = out.baselineCorpus;
    const dIdx = corpus.indexOf(dosingHeading);
    assert.ok(dIdx >= 0, `${c.name}: Dosing heading must be in the packet`);
    assert.ok(corpus.includes(dosingQuote), `${c.name}: Dosing quote must be in the packet`);

    const rootIdx = corpus.indexOf(rootHeading);
    const rIdx = corpus.indexOf(retiredHeading);
    assert.ok(rootIdx >= 0, `${c.name}: root heading must be present`);
    assert.ok(rIdx > rootIdx, `${c.name}: retired heading must precede Dosing`);
    assert.ok(dIdx > rIdx, `${c.name}: Dosing must appear after retired heading`);

    const beforeDosing = corpus.slice(rIdx, dIdx);
    assert.equal(hasOpenFence(beforeDosing), false, `${c.name}: Dosing heading must be outside any open fence`);
    assert.ok(beforeDosing.trimEnd().endsWith(`…(cut)\n${c.expectCloseFence}`), `${c.name}: cut fenced parent body must close its fence after the cut marker`);
    if (c.expectSentence) {
      assert.ok(beforeDosing.includes(retiredSentence), `${c.name}: out-of-service sentence must stay before Dosing`);
    } else {
      assert.ok(beforeDosing.includes("Archived reading."), `${c.name}: fence-first body keeps visible fenced text`);
    }
    if (c.expectClosedLead) {
      assert.ok(beforeDosing.includes(c.expectClosedLead), `${c.name}: closed fence and text before second open fence must stay`);
    }
  }
});

test("Conf147 M2: cut leaf with fenced body never leaves an open fence over its sibling Dosing heading", () => {
  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  const retiredHeading = "### Retired equipment";
  const archivedHeading = "#### Archived telemetry";
  const dosingHeading = "#### Dosing";
  const dosingQuote = "Dose is 100000 mg per load.";
  const archivedLines = Array.from({ length: 700 }, () => "Archived reading.").join("\n");
  const room = {
    title: "North Depot (M2)",
    lineup: [seat],
    slate: [
      "## Existing material",
      `${retiredHeading}\nThis equipment is permanently out of service and must not be used.`,
      `${archivedHeading}\n\`\`\`text\n${archivedLines}\n\`\`\``,
      `${dosingHeading}\n${dosingQuote}`,
      "## Proposals\n" + "Plan. ".repeat(500),
    ].join("\n\n"),
    docs: [{ name: "notes.md", text: "Notes. ".repeat(300) }],
    rounds: [{ roundId: "r1", status: "done", replies: [{ seatIndex: 0, seat, status: "ok", text: "Reply. ".repeat(300) }] }],
  };
  const out = buildChangesPacketWithBaseline(room);
  assert.ok(out.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS, "packet exceeded cap");
  const corpus = out.baselineCorpus;
  const aIdx = corpus.indexOf(archivedHeading);
  const dIdx = corpus.indexOf(dosingHeading);
  assert.ok(aIdx >= 0, "Archived telemetry heading must be in the packet");
  assert.ok(dIdx > aIdx, "Dosing heading must appear after Archived telemetry");
  assert.ok(corpus.includes(dosingQuote), "Dosing quote must be in the packet");
  const archivedPart = corpus.slice(aIdx, dIdx);
  assert.equal(hasOpenFence(archivedPart), false, "Dosing heading must be outside any fence opened by Archived telemetry");
  assert.equal(hasOpenFence(corpus.slice(0, dIdx)), false, "Dosing heading must be outside any open fence");
  assert.ok(archivedPart.includes("Archived reading."), "cut leaf keeps visible fenced text");
  assert.ok(archivedPart.trimEnd().endsWith("…(cut)\n```"), "cut leaf closes its fence after the cut marker");
});

test("Conf147: leaf whose only facts are inside a long fence keeps the first facts and closes the fence", () => {
  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  const factA = "Fact A: initial baseline is 42 mg.";
  const factB = "Fact B: max dwell time is 18 minutes.";
  const archivedLines = Array.from({ length: 700 }, () => "Archived reading.").join("\n");
  const leafHeading = "### Lab protocol";
  const room = {
    title: "North Depot (leaf facts)",
    lineup: [seat],
    slate: [
      "## Existing material",
      `${leafHeading}\n\`\`\`text\n${factA}\n${factB}\n${archivedLines}\n\`\`\``,
      "## Proposals\n" + "Plan. ".repeat(500),
    ].join("\n\n"),
    docs: [{ name: "notes.md", text: "Notes. ".repeat(300) }],
    rounds: [{ roundId: "r1", status: "done", replies: [{ seatIndex: 0, seat, status: "ok", text: "Reply. ".repeat(300) }] }],
  };
  const out = buildChangesPacketWithBaseline(room);
  assert.ok(out.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS, "packet exceeded cap");
  const leafPart = out.baselineParts.find(p => p.startsWith(leafHeading));
  assert.ok(leafPart, "Lab protocol heading must be in the packet");
  assert.ok(leafPart.includes(factA), "first fact inside long fence must stay visible");
  assert.ok(leafPart.includes(factB), "second fact inside long fence must stay visible");
  assert.equal(hasOpenFence(leafPart), false, "leaf fence must be closed");
  assert.ok(leafPart.trimEnd().endsWith("…(cut)\n```"), "leaf fence closes after cut marker");
});

test("Conf147 sweep: cut landing on every position around opening and closing fence lines leaves no open fence and stays within share", () => {
  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  const heading = "## Existing material";
  const label = "[Slate baseline]\n";
  const expectedShare = 2400 - label.length;
  const tail = "\n" + "Archived reading.\n".repeat(40);
  const fillerDocs = [{ name: "notes.md", text: "Notes. ".repeat(600) }];
  const fillerReplies = [{ roundId: "r1", status: "done", replies: [{ seatIndex: 0, seat, status: "ok", text: "Reply. ".repeat(600) }] }];
  const proposals = "\n\n## Proposals\n" + "Plan. ".repeat(900);

  const patterns = [
    { name: "backtick open", body: "```text\nInside line.", closeTail: "```" },
    { name: "tilde open", body: "~~~yaml\nInside line.", closeTail: "~~~" },
    { name: "four-backtick open", body: "````text\n```\nInside line.", closeTail: "````" },
    { name: "backtick close then consecutive tilde open", body: "```text\nInside.\n```\n~~~\nAfter.", closeTail: "~~~" },
    { name: "tilde close then consecutive backtick open", body: "~~~\nInside.\n~~~\n```text\nAfter.", closeTail: "```" },
    { name: "four-backtick close then consecutive backtick open", body: "````text\n```\nInside.\n````\n```text\nAfter.", closeTail: "```" },
    { name: "three-backtick close then five-backtick open", body: "```text\nInside.\n```\n`````\nAfter.", closeTail: "`````" },
    { name: "five-backtick close then three-backtick open", body: "`````\nInside.\n`````\n```text\nAfter.", closeTail: "```" },
  ];

  // Put target near expectedShare so `cutLimit = bodyBudget - 8` lands on every position across `pattern.body`.
  const bodyBudget = expectedShare - heading.length - 1;
  const cutTarget = bodyBudget - 8;
  for (const pat of patterns) {
    const startPad = Math.max(0, cutTarget - pat.body.length - 4);
    const endPad = cutTarget + 4;
    for (let pad = startPad; pad <= endPad; pad++) {
      const prefix = `${"p".repeat(pad)}\n`;
      const pieceText = `${heading}\n${prefix}${pat.body}${tail}${pat.closeTail}`;
      assert.ok(pieceText.length > expectedShare, `${pat.name} pad=${pad}: piece must exceed share`);
      const room = {
        title: "Sweep",
        lineup: [seat],
        slate: pieceText + proposals,
        docs: fillerDocs,
        rounds: fillerReplies,
      };
      const out = buildChangesPacketWithBaseline(room);
      assert.ok(out.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS, `${pat.name} pad=${pad}: packet exceeded cap`);
      const targetPart = out.baselineParts[0];
      assert.ok(targetPart, `${pat.name} pad=${pad}: baseline piece missing`);
      assert.ok(targetPart.length <= expectedShare, `${pat.name} pad=${pad}: len=${targetPart.length} > share=${expectedShare}`);
      assert.equal(hasOpenFence(targetPart), false, `${pat.name} pad=${pad}: open fence left at end: ${JSON.stringify(targetPart.slice(-60))}`);
    }
  }
});

test("Conf142 M1 property: across sizes and nesting depths 2-5 every kept piece carries all whole ancestor headings in order", () => {
  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  const bodyFor = (id, len, fenceMode = "none") => {
    const lead = `Fact_${id}: verified. `;
    if (fenceMode === "backtick") {
      return `${lead}\n\`\`\`text\n${"Archived reading. ".repeat(Math.max(15, Math.ceil(len / 18)))}\n\`\`\``;
    }
    if (fenceMode === "tilde") {
      return `${lead}\n~~~\n\`\`\`\n${"Archived reading. ".repeat(Math.max(15, Math.ceil(len / 18)))}\n~~~`;
    }
    if (fenceMode === "four-backtick") {
      return `${lead}\n\`\`\`\`text\n\`\`\`\n${"Archived reading. ".repeat(Math.max(15, Math.ceil(len / 18)))}\n\`\`\`\``;
    }
    if (fenceMode === "first-line") {
      return `\`\`\`text\n${"Archived reading. ".repeat(Math.max(15, Math.ceil(len / 18)))}\n\`\`\``;
    }
    if (fenceMode === "closed-then-open") {
      return `${lead}\n\`\`\`text\nClosed.\n\`\`\`\nAfter_${id}.\n~~~\n${"Archived reading. ".repeat(Math.max(15, Math.ceil(len / 18)))}\n~~~`;
    }
    return len <= lead.length ? lead.trimEnd() : (lead + "Detail. ".repeat(Math.ceil((len - lead.length) / 8))).slice(0, len).trimEnd();
  };

  for (const depth of [2, 3, 4, 5]) {
    for (const siblings of [5, 25, 80]) {
      for (const [parentBodyLen, fenceMode] of [
        [0, "none"],
        [40, "none"],
        [140, "none"],
        [260, "none"],
        [260, "backtick"],
        [260, "tilde"],
        [260, "four-backtick"],
        [260, "first-line"],
        [260, "closed-then-open"],
      ]) {
        for (const headingPad of [0, 40, 90]) {
          // Build a nested tree rooted at "## Existing material" (level 2) down to depth (level 2 + depth - 1).
          const nodeHeading = new Map();
          const nodeAncestors = new Map();
          const lines = [];
          const rootId = "root";
          const rootHeading = `## Existing material${headingPad ? " " + "r".repeat(headingPad) : ""}`;
          nodeHeading.set(rootId, rootHeading);
          nodeAncestors.set(rootId, []);
          lines.push(parentBodyLen ? `${rootHeading}\n${bodyFor(rootId, parentBodyLen, fenceMode)}` : rootHeading);

          // Primary deep chain down to `depth`.
          let chain = [rootId];
          for (let d = 2; d <= depth; d++) {
            const id = `chain_d${d}`;
            const hashes = "#".repeat(Math.min(6, d + 1));
            const h = `${hashes} Ancestor ${d}${headingPad ? " " + "p".repeat(headingPad) : ""}`;
            nodeHeading.set(id, h);
            nodeAncestors.set(id, [...chain]);
            const isLeaf = d === depth;
            lines.push(isLeaf || parentBodyLen
              ? `${h}\n${bodyFor(id, isLeaf ? 24 : parentBodyLen, fenceMode)}`
              : h);
            chain.push(id);
          }

          // Siblings at level 3 (and short leaves so allocation pressure varies).
          for (let s = 0; s < siblings; s++) {
            const id = `sib_${s}`;
            const h = `### Sibling ${s}`;
            nodeHeading.set(id, h);
            nodeAncestors.set(id, [rootId]);
            lines.push(`${h}\n${bodyFor(id, 45)}`);
          }

          const room = {
            title: "NestProp",
            lineup: [seat],
            slate: [...lines, "## Proposals\n" + "Plan. ".repeat(800)].join("\n\n"),
            docs: [{ name: "notes.md", text: "Notes. ".repeat(400) }],
            rounds: [{ roundId: "r1", status: "done", replies: [{ seatIndex: 0, seat, status: "ok", text: "Reply. ".repeat(400) }] }],
          };
          const out = buildChangesPacketWithBaseline(room);
          const tag = `depth=${depth} sib=${siblings} pBody=${parentBodyLen} fence=${fenceMode} hPad=${headingPad}`;
          assert.ok(out.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS, `${tag}: packet exceeded cap`);

          // Inspect emitted slate baseline block (between "[Slate baseline]\n" and the next "\n\n").
          const slateStart = out.packetText.indexOf("[Slate baseline]\n");
          if (slateStart === -1) continue;
          const bodyStart = slateStart + "[Slate baseline]\n".length;
          const nextBlock = out.packetText.indexOf("\n\nSlate:\n", bodyStart);
          const nextDoc = out.packetText.indexOf("\n\n[Doc baseline:", bodyStart);
          const nextDocs = out.packetText.indexOf("\n\nAttached docs", bodyStart);
          const nextReplies = out.packetText.indexOf("\n\nCompleted round", bodyStart);
          const ends = [nextBlock, nextDoc, nextDocs, nextReplies].filter(x => x !== -1);
          const block = out.packetText.slice(bodyStart, ends.length ? Math.min(...ends) : out.packetText.length);
          const parts = block.split("\n\n");
          for (let i = 0; i < parts.length; i++) {
            assert.equal(hasOpenFence(parts[i]), false, `${tag}: part ${i} leaves an open fence`);
          }

          for (const [id, ancestors] of nodeAncestors.entries()) {
            const partIdx = parts.findIndex(p => p.includes(`Fact_${id}:`) || p === nodeHeading.get(id) || p.startsWith(`${nodeHeading.get(id)}\n`));
            if (partIdx === -1) continue;
            let lastPos = -1;
            for (const ancId of ancestors) {
              const ancH = nodeHeading.get(ancId);
              const ancIdx = parts.findIndex((p, idx) => idx < partIdx && (p === ancH || p.startsWith(`${ancH}\n`)));
              assert.ok(
                ancIdx > lastPos,
                `${tag}: kept piece ${id} missing whole ancestor heading ${JSON.stringify(ancH)} in order before it`,
              );
              // No kept child heading may appear inside an open fence left by an ancestor.
              assert.equal(
                hasOpenFence(parts[ancIdx]),
                false,
                `${tag}: ancestor ${ancId} leaves an open fence before kept child ${id}`,
              );
              // When parent has a body, verify up to 160 chars of body are present (or fence-trimmed with cut marker).
              if (parentBodyLen > 0) {
                const ancPart = parts[ancIdx];
                const nl = ancPart.indexOf("\n");
                assert.ok(nl !== -1, `${tag}: ancestor ${ancId} missing body`);
                const ancBody = ancPart.slice(nl + 1);
                const fullBody = bodyFor(ancId, parentBodyLen, fenceMode);
                if (fenceMode !== "none") {
                  assert.ok(ancBody.length <= fullBody.length, `${tag}: ancestor ${ancId} exceeded full body`);
                  if (ancBody !== fullBody && ancBody !== "…(cut)") {
                    const closedMatch = /^(.*) …\(cut\)(?:\n(`{3,}|~{3,}))?$/s.exec(ancBody);
                    const beforeFenceMatch = /^(.*)\n…\(cut\)$/s.exec(ancBody);
                    const m = closedMatch || beforeFenceMatch;
                    assert.ok(m, `${tag}: ancestor ${ancId} fenced body must end with cut marker (plus optional closing fence), got ${JSON.stringify(ancBody.slice(-30))}`);
                    assert.ok(fullBody.startsWith(m[1]), `${tag}: ancestor ${ancId} fenced body must match prefix`);
                  }
                } else if (parentBodyLen <= 160) {
                  assert.equal(ancBody, fullBody, `${tag}: ancestor ${ancId} body <=160 must be whole`);
                } else {
                  assert.ok(
                    ancBody === fullBody || (ancBody.endsWith(" …(cut)") && ancBody.length >= 160 && fullBody.startsWith(ancBody.slice(0, -7))),
                    `${tag}: ancestor ${ancId} body >160 must keep >=160 chars with …(cut), got len=${ancBody.length}`,
                  );
                }
              }
              lastPos = ancIdx;
            }
          }
        }
      }
    }
  }
});

test("Conf149 M1: when re-clipped fence plus closing line does not fit, lines before the first clip's open fence and warning stay", () => {
  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  const rootHeading = "## Existing material";
  const pumpHeading = "### Archived pump";
  const warning = "The archived pump is retired. Never operate it.";
  const dosingHeading = "#### Dosing";
  const dosingQuote = "Dose is 6 mL.";
  const dosingPiece = `${dosingHeading}\n${dosingQuote}`;
  const label = "[Slate baseline]\n";
  // Baseline budget is capped at priorityFloor = 2400 when non-priority sections are large.
  // root (no body) + dosing (whole) + pump (all remaining space) + 2 separators of "\n\n".
  const pumpShare = 2400 - label.length - rootHeading.length - 2 - dosingPiece.length - 2;
  const bodyBudget = pumpShare - pumpHeading.length - 1;
  const fillerDocs = [{ name: "notes.md", text: "Notes. ".repeat(600) }];
  const fillerReplies = [{ roundId: "r1", status: "done", replies: [{ seatIndex: 0, seat, status: "ok", text: "Reply. ".repeat(600) }] }];
  const proposals = "\n\n## Proposals\n" + "Plan. ".repeat(900);
  const longLog = "Archived reading.\n".repeat(40);

  let sawFallback = false;
  for (const between of ["\n", "\nLog follows.\n"]) {
    // Vary the length inside the closed 5-backtick example so the cut point sweeps 1 char at a time
    // across the closing line of the 5-backtick fence and the opening line of the 3-backtick fence.
    const fixedPrefix = `${warning}\n\`\`\`\`\`markdown\n`;
    const closeAndOpen = `\n\`\`\`\`\`${between}\`\`\`text\n`;
    const target = bodyBudget - 8;
    const minPad = Math.max(0, target - fixedPrefix.length - closeAndOpen.length - 6);
    const maxPad = Math.max(minPad, target - fixedPrefix.length + 2);
    for (let pad = minPad; pad <= maxPad; pad++) {
      const exampleBody = "x".repeat(pad);
      const pumpBody = `${fixedPrefix}${exampleBody}${closeAndOpen}${longLog}\`\`\``;
      assert.ok(pumpBody.length > bodyBudget, `pad=${pad}: pump body must exceed bodyBudget`);
      const firstClip = pumpBody.slice(0, bodyBudget - 8) + " …(cut)";
      const firstClipHadWarning = firstClip.includes(warning);
      const room = {
        title: "Pump Sweep",
        lineup: [seat],
        slate: [rootHeading, `${pumpHeading}\n${pumpBody}`, dosingPiece].join("\n\n") + proposals,
        docs: fillerDocs,
        rounds: fillerReplies,
      };
      const out = buildChangesPacketWithBaseline(room);
      const tag = `between=${JSON.stringify(between)} pad=${pad}`;
      assert.ok(out.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS, `${tag}: packet exceeded cap`);
      const corpus = out.baselineCorpus;
      const dIdx = corpus.indexOf(dosingHeading);
      if (dIdx === -1) continue;
      assert.ok(corpus.includes(dosingQuote), `${tag}: Dosing quote must stay with Dosing heading`);
      const pIdx = corpus.indexOf(pumpHeading);
      assert.ok(pIdx >= 0 && pIdx < dIdx, `${tag}: Archived pump heading must precede Dosing`);
      const pumpPart = corpus.slice(pIdx, dIdx).trimEnd();
      assert.ok(pumpPart.length <= pumpShare, `${tag}: len=${pumpPart.length} > share=${pumpShare}`);
      assert.equal(hasOpenFence(pumpPart), false, `${tag}: open fence left before Dosing: ${JSON.stringify(pumpPart.slice(-60))}`);
      if (firstClipHadWarning) {
        assert.ok(pumpPart.includes(warning), `${tag}: warning erased from kept Archived pump: ${JSON.stringify(pumpPart)}`);
      }
      if (pumpPart.endsWith("\n…(cut)")) sawFallback = true;
    }
  }
  assert.ok(sawFallback, "sweep must actually exercise the before-fence fallback");
});

test("Conf149 M2: shortened Setext (=== and ---) headings still parse as headings of the same level", () => {
  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  const fillerDocs = [{ name: "notes.md", text: "Notes. ".repeat(600) }];
  const fillerReplies = [{ roundId: "r1", status: "done", replies: [{ seatIndex: 0, seat, status: "ok", text: "Reply. ".repeat(600) }] }];
  const proposals = "\n\n## Proposals\n" + "Plan. ".repeat(900);

  // Black-box heading level check using the module's own splitter via buildChangesPacketWithBaseline.
  const parseLevelViaModule = (part) => {
    const underL1 = buildChangesPacketWithBaseline({
      title: "Probe1",
      lineup: [seat],
      slate: `# Proposals\n\n${part}`,
      docs: [],
      rounds: [],
    });
    const underL2 = buildChangesPacketWithBaseline({
      title: "Probe2",
      lineup: [seat],
      slate: `## Proposals\n\n${part}`,
      docs: [],
      rounds: [],
    });
    const firstLine = part.split("\n")[0];
    if (underL1.baselineCorpus.includes(firstLine)) return 1;
    if (underL2.baselineCorpus.includes(firstLine)) return 2;
    return 0;
  };

  // Put 20 level-2 (---) subsections before 20 level-1 (===) subsections so none has children
  // and all 40 headings are eligible to be clipped under a tight baseline budget.
  const subsections = [];
  const expectedLevel = new Map();
  for (let i = 0; i < 20; i++) {
    const prefix = `Baseline L2 Sub ${String(i).padStart(2, "0")}`;
    const title = `${prefix} with a deliberately long descriptive heading title about pump valves and pressure limits`;
    const body = `Details for L2 subsection ${i}. `.repeat(6).trimEnd();
    subsections.push(`${title}\n${"-".repeat(title.length)}\n${body}`);
    expectedLevel.set(prefix, 2);
  }
  for (let i = 0; i < 20; i++) {
    const prefix = `Baseline L1 Sub ${String(i).padStart(2, "0")}`;
    const title = `${prefix} with a deliberately long descriptive heading title about archive boilers and safety checks`;
    const body = `Details for L1 subsection ${i}. `.repeat(6).trimEnd();
    subsections.push(`${title}\n${"=".repeat(title.length)}\n${body}`);
    expectedLevel.set(prefix, 1);
  }

  const out = buildChangesPacketWithBaseline({
    title: "Setext 40",
    lineup: [seat],
    slate: subsections.join("\n\n") + proposals,
    docs: fillerDocs,
    rounds: fillerReplies,
  });
  assert.ok(out.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS, "packet exceeded cap");
  const slateParts = out.baselineParts.filter(p => p.startsWith("Baseline L"));
  assert.ok(slateParts.length > 0, "expected kept baseline subsections");
  let sawClippedSetext = false;
  for (const part of slateParts) {
    const m = /^(Baseline L([12]) Sub \d{2})/.exec(part);
    assert.ok(m, `unexpected baseline part: ${JSON.stringify(part.slice(0, 80))}`);
    const wantLevel = expectedLevel.get(m[1]);
    const gotLevel = parseLevelViaModule(part);
    assert.equal(gotLevel, wantLevel, `${m[1]} lost heading level: got=${gotLevel} want=${wantLevel} part=${JSON.stringify(part)}`);
    if (part.includes("…(cut)")) sawClippedSetext = true;
  }
  assert.ok(sawClippedSetext, "expected at least one clipped Setext heading in the 40-subsection Slate");

  // Sweep varying title lengths, underline lengths, and body lengths across tight shares
  // (including cases where a long underline alone forces clipping, and both === and ---).
  for (const [mark, wantLevel] of [["=", 1], ["-", 2]]) {
    for (const titleLen of [20, 35, 45, 70, 120]) {
      for (const underlineLen of [3, 10, 40, 80]) {
        const prefix = `Baseline ${wantLevel}x`;
        const title = `${prefix} ${"T".repeat(Math.max(0, titleLen - prefix.length - 1))}`;
        const body = "Detail. ".repeat(350);
        const h = `${title}\n${mark.repeat(underlineLen)}`;
        const res = buildChangesPacketWithBaseline({
          title: "SetextSweep",
          lineup: [seat],
          slate: `${h}\n${body}` + proposals,
          docs: fillerDocs,
          rounds: fillerReplies,
        });
        assert.ok(res.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS);
        const part = res.baselineParts[0];
        assert.ok(part, `missing part for mark=${mark} t=${titleLen} u=${underlineLen}`);
        assert.ok(part.length <= 2400, `part exceeded 2400`);
        const gotLevel = parseLevelViaModule(part);
        assert.equal(gotLevel, wantLevel, `mark=${mark} t=${titleLen} u=${underlineLen}: got=${gotLevel} want=${wantLevel} part=${JSON.stringify(part.slice(0, 100))}`);
      }
    }
  }

  // Also test clipped Setext headings when body fits but heading is squeezed by a tight total share
  // (20+ siblings sharing 2400 chars).
  for (const count of [18, 22, 26, 30, 34]) {
    const tightSubs = Array.from({ length: count }, (_, i) => {
      const mark = i < Math.floor(count / 2) ? "-" : "=";
      const prefix = `Baseline T${mark === "=" ? 1 : 2} #${String(i).padStart(2, "0")}`;
      const title = `${prefix} ${"H".repeat(60)}`;
      return `${title}\n${mark.repeat(3)}\nBody ${i}.`;
    });
    const res = buildChangesPacketWithBaseline({
      title: "SetextTight",
      lineup: [seat],
      slate: tightSubs.join("\n\n") + proposals,
      docs: fillerDocs,
      rounds: fillerReplies,
    });
    assert.ok(res.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS);
    const tightParts = res.baselineParts.filter(p => p.startsWith("Baseline T"));
    assert.ok(tightParts.length > 0);
    for (const part of tightParts) {
      const m = /^Baseline T([12]) #\d{2}/.exec(part);
      assert.ok(m, `count=${count}: unexpected part ${JSON.stringify(part.slice(0, 80))}`);
      const wantLevel = Number(m[1]);
      const gotLevel = parseLevelViaModule(part);
      assert.equal(gotLevel, wantLevel, `count=${count}: got=${gotLevel} want=${wantLevel} part=${JSON.stringify(part)}`);
    }
  }
});

test("idea-4030: clipping multiline Setext titles keeps dash continuations on the title line", () => {
  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  // Saturated excerpts leave 2,400 chars for the baseline. After the Slate label,
  // the heading gets 953 chars, with 941 available before the cut marker and underline.
  const headingLimit = 953;
  for (const { mark, leadLength, continuation } of [
    { mark: "=", leadLength: 939, continuation: "-continuation " },
    { mark: "-", leadLength: 900, continuation: "    - continuation " },
  ]) {
    const lead = "Baseline ".padEnd(leadLength, "T");
    const title = `${lead}\n${continuation}${"C".repeat(200)}`;
    const out = buildChangesPacketWithBaseline({
      title: "Multiline Setext",
      lineup: [seat],
      slate: `${title}\n${mark.repeat(3)}\n${"Detail. ".repeat(350)}\n\n## Proposals\n${"Plan. ".repeat(900)}`,
      docs: [{ name: "notes.md", text: "Notes. ".repeat(600) }],
      rounds: [{ roundId: "r1", status: "done", replies: [{ seatIndex: 0, seat, status: "ok", text: "Reply. ".repeat(600) }] }],
    });
    const [titleLine, underline] = out.baselineParts[0].split("\n");
    const joinedTitle = `${lead} ${continuation.trimStart()}${"C".repeat(200)}`;
    assert.equal(titleLine, `${joinedTitle.slice(0, headingLimit - 12)} …(cut)`);
    assert.equal(underline, mark.repeat(3));
    assert.ok(titleLine.length + 1 + underline.length <= headingLimit);
    assert.ok(out.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS);
  }
});

test("idea-4029: clipped multiline and fence-prefixed Setext headings preserve heading level under budget pressure", () => {
  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  const fillerDocs = [{ name: "notes.md", text: "Notes. ".repeat(600) }];
  const fillerReplies = [{ roundId: "r1", status: "done", replies: [{ seatIndex: 0, seat, status: "ok", text: "Reply. ".repeat(600) }] }];
  const proposals = "\n\n## Proposals\n" + "Plan. ".repeat(900);

  const parseLevelViaModule = (part) => {
    const underL1 = buildChangesPacketWithBaseline({ title: "P1", lineup: [seat], slate: `# Proposals\n\n${part}`, docs: [], rounds: [] });
    const underL2 = buildChangesPacketWithBaseline({ title: "P2", lineup: [seat], slate: `## Proposals\n\n${part}`, docs: [], rounds: [] });
    const firstLine = part.split("\n")[0];
    if (underL1.baselineCorpus.includes(firstLine)) return 1;
    if (underL2.baselineCorpus.includes(firstLine)) return 2;
    return 0;
  };

  // (a) Multiline Setext title "Existing material target!!\n-QQQ…" above "---" (and similar
  // block-marker continuations) must never split into a separate list/rule line when shortened.
  const sibs = Array.from({ length: 28 }, (_, i) => `Existing material sib ${i} ${"x".repeat(40)}\n===\n${"Body. ".repeat(20)}`);
  let sawClippedMultiline = false;
  for (const [mark, wantLevel] of [["-", 2], ["=", 1]]) {
    for (const cont of ["-QQQ", "+QQQ", "*QQQ", "#QQQ", "1.QQQ", "1)QQQ", "    -QQQ", "    +QQQ", "    *QQQ", "    >QQQ", "    #QQQ", "    1.QQQ"]) {
      const targetHeading = `Existing material target!!\n${cont}${"Q".repeat(200)}\n${mark.repeat(3)}`;
      assert.equal(parseLevelViaModule(targetHeading), wantLevel, `setup must be valid Setext L${wantLevel} for ${JSON.stringify(cont)}`);
      const out = buildChangesPacketWithBaseline({
        title: "MultilineSetext4029",
        lineup: [seat],
        slate: [`${targetHeading}\n${"Detail. ".repeat(20)}`, ...sibs].join("\n\n") + proposals,
        docs: fillerDocs,
        rounds: fillerReplies,
      });
      assert.ok(out.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS);
      const part = out.baselineParts.find(p => p.includes("Existing material target!!"));
      assert.ok(part, `expected target baseline part for mark=${mark} cont=${cont}`);
      const firstLine = part.split("\n")[0];
      assert.ok(firstLine.includes(" …(cut)"), `expected clipped heading for mark=${mark} cont=${cont}, got ${JSON.stringify(part)}`);
      sawClippedMultiline = true;
      assert.equal(parseLevelViaModule(part), wantLevel, `mark=${mark} cont=${cont} lost heading level: ${JSON.stringify(part)}`);
    }
  }
  assert.ok(sawClippedMultiline);

  // (b) Backtick-prefixed Setext heading with a later inline backtick (valid CommonMark paragraph)
  // loses its closing backtick under clipping; it must fall back to an ATX heading of the same level
  // instead of emitting an unclosed code fence line.
  for (const [mark, wantLevel, atxPrefix] of [["=", 1, "# "], ["-", 2, "## "]]) {
    const title = "```Existing material padded heading long enough to clip before the `backtick` end " + "Z".repeat(40);
    const fullHeading = `${title}\n${mark.repeat(3)}`;
    assert.equal(parseLevelViaModule(fullHeading), wantLevel, `setup must be valid Setext L${wantLevel}`);
    const out = buildChangesPacketWithBaseline({
      title: "FencePrefixSetext4029",
      lineup: [seat],
      slate: [`${fullHeading}\n${"Detail. ".repeat(20)}`, ...sibs].join("\n\n") + proposals,
      docs: fillerDocs,
      rounds: fillerReplies,
    });
    assert.ok(out.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS);
    const part = out.baselineParts.find(p => p.includes("Existing material padded"));
    assert.ok(part, `expected fence-prefixed baseline part for mark=${mark}`);
    assert.ok(part.split("\n")[0].startsWith(atxPrefix), `expected ATX L${wantLevel} fallback, got ${JSON.stringify(part)}`);
    assert.ok(part.split("\n")[0].includes(" …(cut)"), `expected cut marker, got ${JSON.stringify(part)}`);
    assert.equal(hasOpenFence(part), false, `clipped heading left an open fence: ${JSON.stringify(part)}`);
    assert.equal(parseLevelViaModule(part), wantLevel, `fence-prefixed Setext lost L${wantLevel}: ${JSON.stringify(part)}`);
  }

  // (c) Short Setext headings that fit remain byte-identical.
  const shortHeading = "Existing material short\n-QQQ\n---";
  const shortOut = buildChangesPacketWithBaseline({
    title: "ShortSetext4029",
    lineup: [seat],
    slate: `${shortHeading}\nUnchanged body.`,
    docs: [],
    rounds: [],
  });
  assert.equal(shortOut.baselineParts[0], `${shortHeading}\nUnchanged body.`);
});

test("Conf149 property: depth 2-5 with mixed fence lengths and Setext headings (levels 1 and 2 only)", () => {
  const seat = { label: "Claude Sonnet 5.5", model: "claude-sonnet-5-5" };
  const fillerDocs = [{ name: "notes.md", text: "Notes. ".repeat(400) }];
  const fillerReplies = [{ roundId: "r1", status: "done", replies: [{ seatIndex: 0, seat, status: "ok", text: "Reply. ".repeat(400) }] }];
  const proposals = "\n\n## Proposals\n" + "Plan. ".repeat(800);

  const mixedBody = (id, mode) => {
    const warn = `Warn_${id}: retired equipment.`;
    const filler = "Archived reading. ".repeat(22);
    if (mode === "5bt-then-3bt") {
      return `${warn}\n\`\`\`\`\`md\nClosed example.\n\`\`\`\`\`\n\`\`\`text\n${filler}\n\`\`\``;
    }
    if (mode === "3bt-then-5bt") {
      return `${warn}\n\`\`\`text\nClosed example.\n\`\`\`\n\`\`\`\`\`md\n${filler}\n\`\`\`\`\``;
    }
    if (mode === "4tilde-then-3bt") {
      return `${warn}\n~~~~text\nClosed tilde.\n~~~~\n\`\`\`text\n${filler}\n\`\`\``;
    }
    return `${warn}\nDetail. `.repeat(10).trimEnd();
  };

  for (const depth of [2, 3, 4, 5]) {
    for (const headingStyle of ["setext-l1-root", "setext-l2-root"]) {
      for (const fenceMode of ["none", "5bt-then-3bt", "3bt-then-5bt", "4tilde-then-3bt"]) {
        const nodeHeading = new Map();
        const nodeAncestors = new Map();
        const nodeLevel = new Map();
        const lines = [];
        const rootId = "root";
        const rootTitle = "Existing material archive root";
        const rootLevel = headingStyle === "setext-l1-root" ? 1 : 2;
        const rootMark = rootLevel === 1 ? "=" : "-";
        const rootHeading = `${rootTitle}\n${rootMark.repeat(3)}`;
        nodeHeading.set(rootId, rootHeading);
        nodeAncestors.set(rootId, []);
        nodeLevel.set(rootId, rootLevel);
        lines.push(`${rootHeading}\n${mixedBody(rootId, fenceMode)}`);

        let chain = [rootId];
        for (let d = 2; d <= depth; d++) {
          const id = `chain_d${d}`;
          const lvl = Math.min(6, rootLevel + d - 1);
          const h = (lvl === 2 && headingStyle === "setext-l1-root")
            ? `Ancestor ${d} setext level two heading\n---`
            : `${"#".repeat(lvl)} Ancestor ${d}`;
          nodeHeading.set(id, h);
          nodeAncestors.set(id, [...chain]);
          nodeLevel.set(id, lvl);
          const isLeaf = d === depth;
          lines.push(`${h}\n${isLeaf ? `Fact_${id}: verified.` : mixedBody(id, fenceMode)}`);
          chain.push(id);
        }

        const room = {
          title: "MixProp",
          lineup: [seat],
          slate: [...lines, proposals].join("\n\n"),
          docs: fillerDocs,
          rounds: fillerReplies,
        };
        const out = buildChangesPacketWithBaseline(room);
        const tag = `depth=${depth} style=${headingStyle} fence=${fenceMode}`;
        assert.ok(out.packetText.length <= MAX_EXTRACTOR_PACKET_CHARS, `${tag}: packet exceeded cap`);
        const corpus = out.baselineCorpus;
        const parts = corpus.split("\n\n");
        for (let i = 0; i < parts.length; i++) {
          assert.equal(hasOpenFence(parts[i]), false, `${tag}: part ${i} leaves an open fence`);
        }

        for (const [id, ancestors] of nodeAncestors.entries()) {
          const h = nodeHeading.get(id);
          const partIdx = parts.findIndex(p => p.includes(`Fact_${id}:`) || p === h || p.startsWith(`${h}\n`));
          if (partIdx === -1) continue;
          let lastPos = -1;
          for (const ancId of ancestors) {
            const ancH = nodeHeading.get(ancId);
            const ancIdx = parts.findIndex((p, idx) => idx < partIdx && (p === ancH || p.startsWith(`${ancH}\n`)));
            assert.ok(ancIdx > lastPos, `${tag}: kept ${id} missing ancestor ${ancId}`);
            assert.equal(hasOpenFence(parts[ancIdx]), false, `${tag}: ancestor ${ancId} leaves an open fence`);
            const ancBody = parts[ancIdx].slice(ancH.length + 1);
            const fullBody = mixedBody(ancId, fenceMode);
            if (fenceMode !== "none") {
              assert.ok(ancBody.length <= fullBody.length, `${tag}: ancestor ${ancId} exceeded full body`);
              if (ancBody !== fullBody && ancBody !== "…(cut)") {
                const closedMatch = /^(.*) …\(cut\)(?:\n(`{3,}|~{3,}))?$/s.exec(ancBody);
                const beforeFenceMatch = /^(.*)\n…\(cut\)$/s.exec(ancBody);
                const m = closedMatch || beforeFenceMatch;
                assert.ok(m, `${tag}: ancestor ${ancId} unexpected cut ending: ${JSON.stringify(ancBody.slice(-40))}`);
                assert.ok(fullBody.startsWith(m[1]), `${tag}: ancestor ${ancId} cut text must be a prefix of full body`);
              }
            }
            lastPos = ancIdx;
          }
        }
      }
    }
  }
});
