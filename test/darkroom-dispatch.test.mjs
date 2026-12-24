import assert from "node:assert/strict";
import { test } from "node:test";
import { ART_DUET, ART_PAINTERS } from "../server/art-duet.mjs";
import { assembleDarkroomSendPayload, assembleMissingBatchBrief, assembleMissingSlotBrief, assembleNewTakeBrief, batchTarget, resolveDarkroomTargets } from "../src/darkroomDispatch.ts";

const context = { projectId: "studio", selectedAgentId: "buddy" };
const agent = (id, profile, role = "worker") => ({
  id, title: id, status: "idle", labels: { team: "studio", role, profile },
});
const lead = agent("lead", "", "lead");
const buddy = agent("buddy", "", "brainstorm");
const director = agent("director", "Art Director");
const painter = agent("painter", "Art Painter");

test("painters precede directors, then selected Squad chat and coordinators", () => {
  const agents = [lead, director, buddy, painter];
  const targets = resolveDarkroomTargets(agents, context);
  assert.deepEqual(targets, { defaultTarget: painter, artAgents: [painter, director], otherAgents: [lead, buddy], hasArtAgent: true });
  assert.equal(resolveDarkroomTargets(agents.slice(0, 3), context).defaultTarget, director);
  assert.equal(resolveDarkroomTargets([lead, buddy], context).defaultTarget, buddy);
  assert.equal(resolveDarkroomTargets([agent("helper"), lead], context).defaultTarget, lead);
  const roleOnly = agent("role-only", "", "art-painter");
  assert.equal(resolveDarkroomTargets([director, roleOnly], context).defaultTarget, roleOnly);
  for (const profile of ART_PAINTERS) {
    const first = agent("p", profile);
    const second = agent("d", ART_DUET[profile]);
    assert.deepEqual(resolveDarkroomTargets([second, first], context).artAgents, [first, second]);
  }
});

test("dead, retired and foreign agents cannot be selected, even from an active tab", () => {
  const excluded = [
    ...["closed", "exited", "archived", "error"].map(status => ({ ...painter, status })),
    { ...director, archivedAt: "2026-01-01" }, { ...lead, title: "(old) Lead" },
    agent("retired", "Art Painter", "former-lead"), agent("past", "", "former-brainstorm"),
    { ...buddy, labels: { ...buddy.labels, team: "elsewhere" } }, { ...painter, teamId: "elsewhere" },
  ];
  assert.deepEqual(resolveDarkroomTargets(excluded, context), {
    defaultTarget: undefined, artAgents: [], otherAgents: [], hasArtAgent: false,
  });
});

const png = data => ({ data, mimeType: "image/png", width: 10, height: 20 });
const payload = {
  markdown: '## Darkroom annotations\n\n- **#1 Box**\n  > Fix "glow" 🌟',
  overview: png("AAAA"), crops: [png("BBBB"), png("C".repeat(200)), png("DDDD")],
};
const bytes = value => Buffer.byteLength(JSON.stringify(value));

test("send carries optional note, markdown and only base64 + MIME in overview-first order", () => {
  const result = assembleDarkroomSendPayload(payload, { overallNote: "  Final pass  " });
  assert.equal(result.text, "Final pass\n\n" + payload.markdown);
  assert.deepEqual(result.images, [payload.overview, ...payload.crops].map(({ data, mimeType }) => ({ data, mimeType })));
});

test("count and UTF-8 JSON limits preserve notes, account for the omission notice and reject oversized overviews", () => {
  const limited = assembleDarkroomSendPayload(payload, { maxImages: 2 });
  assert.equal(limited.images.length, 2);
  assert.ok(limited.text.startsWith(payload.markdown));
  assert.match(limited.text, /2 crop.*omitted/);
  assert.deepEqual(assembleDarkroomSendPayload(payload, { maxBytes: bytes(limited) }), limited);
  const overviewOnly = assembleDarkroomSendPayload(payload, { maxBytes: bytes(limited) - 1 });
  assert.equal(overviewOnly.images.length, 1);
  assert.match(overviewOnly.text, /3 crop.*omitted/);
  assert.throws(() => assembleDarkroomSendPayload(payload, { maxBytes: 1 }), /exceed/);
  const all = assembleDarkroomSendPayload(payload);
  assert.deepEqual(assembleDarkroomSendPayload(payload, { maxBytes: bytes(all) }), all);
});

test("one brief covers every missing slot and carries the place's look", () => {
  const pilot = { title: "Night Pilot", kind: "cast", unit: "Alpha", brief: "Deck coat." };
  const gate = { title: "North Gate" };
  const look = { anchor: "art/clerk.png", palette: ["#111111", "#222222"] };
  const text = assembleMissingBatchBrief([pilot, gate], look);
  assert.match(text, /these 2 missing/);
  assert.match(text, /Slot 1 of 2\nTitle: Night Pilot\nKind: cast\nUnit: Alpha\nDeck coat\./);
  assert.match(text, /Slot 2 of 2\nTitle: North Gate\n\nMatch the style of: art\/clerk\.png\nPalette: #111111 #222222$/);
  assert.equal(assembleMissingBatchBrief([gate], look), assembleMissingSlotBrief(gate, look));
  assert.doesNotMatch(assembleMissingBatchBrief([pilot, gate]), /style of|Palette|undefined/);
  assert.throws(() => assembleMissingBatchBrief([]), /Nothing is missing/);
});

test("a batch goes to the Art Agent, then the lead, then the Buddy, never another worker", () => {
  const worker = agent("worker", "Implement");
  const pick = (agents) => batchTarget(resolveDarkroomTargets(agents, { projectId: "studio", selectedAgentId: "worker" }))?.id;
  assert.equal(pick([worker, buddy, lead, director]), "director");
  assert.equal(pick([worker, buddy, lead]), "lead");
  assert.equal(pick([worker, buddy]), "buddy");
  assert.equal(pick([worker]), undefined);
});

test("the number of takes picked reaches every kind of request, and one take reads as one", () => {
  const slot = { title: "Night Pilot" };
  assert.match(assembleMissingSlotBrief(slot, undefined, 3), /3 takes for this .*_v1 to _v3/s);
  assert.match(assembleMissingBatchBrief([slot, { title: "North Gate" }], undefined, 2), /2 takes for each of these 2 .*_v1 to _v2/s);
  assert.match(assembleNewTakeBrief("Boss", { path: "art/boss.png" }, "", 4), /4 new takes/);
  assert.match(assembleMissingSlotBrief(slot), /Generate a take /);
  assert.doesNotMatch(assembleMissingSlotBrief(slot), /_v1/);
  assert.match(assembleNewTakeBrief("Boss", { path: "art/boss.png" }, ""), /Generate a new take /);
});
