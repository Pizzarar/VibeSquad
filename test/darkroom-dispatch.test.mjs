import assert from "node:assert/strict";
import { test } from "node:test";
import { ART_DUET, ART_PAINTERS } from "../server/art-duet.mjs";
import {
  assembleDarkroomSendPayload,
  assembleMissingBatchBrief,
  assembleMissingSlotBrief,
  assembleNewTakeBrief,
  batchTarget,
  findArrivedRedoTake,
  formatDarkroomRedoPrompt,
  isRedoWaitingForCard,
  mergeArrivedTakeKeys,
  nextRedoReturnTarget,
  resolveActiveRedos,
  resolveDarkroomTargets,
} from "../src/darkroomDispatch.ts";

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

test("nextRedoReturnTarget computes deterministic lane/unit/subject_vN.png and parentTake", () => {
  const genAsset = {
    path: "art/hero/knight.png",
    name: "knight.png",
    manifest: { source: "generated", lane: "art", unit: "hero", file: "knight.png" },
  };
  assert.deepEqual(nextRedoReturnTarget(genAsset), {
    returnPath: "art/hero/knight_v2.png",
    parentTake: "generated:art/hero/knight.png",
  });

  // Computes next unused vN past existing versions (including gaps and source: prefixes).
  assert.deepEqual(
    nextRedoReturnTarget(genAsset, [
      "generated:art/hero/knight_v2.png",
      "art/hero/r1/knight_v4.png",
      "art/other/knight_v9.png",
      "art/hero/dark_knight_v12.png",
    ]),
    {
      returnPath: "art/hero/knight_v5.png",
      parentTake: "generated:art/hero/knight.png",
    },
  );

  // Uses the asset's own _vN when it is higher than other versions.
  const v3Asset = {
    path: "art/hero/knight_v3.png",
    name: "knight_v3.png",
    manifest: { source: "generated", lane: "art", unit: "hero", file: "knight_v3.png" },
  };
  assert.deepEqual(nextRedoReturnTarget(v3Asset, ["art/hero/knight_v2.png"]), {
    returnPath: "art/hero/knight_v4.png",
    parentTake: "generated:art/hero/knight_v3.png",
  });

  // Project assets default to darkroom/edits/<subject>_vN.png matching server/darkroom-edit.mjs.
  const projectAsset = { path: "assets/props/lantern.png", name: "lantern.png" };
  assert.deepEqual(nextRedoReturnTarget(projectAsset, ["generated:darkroom/edits/lantern_v2.png"]), {
    returnPath: "darkroom/edits/lantern_v3.png",
    parentTake: "project:assets/props/lantern.png",
  });

  // Unsafe lane/unit segments fall back safely to darkroom/edits.
  const unsafeAsset = {
    path: "assets/icon.png",
    name: "icon.png",
    manifest: { source: "scratch", lane: "../escape", unit: "bad:unit" },
  };
  assert.deepEqual(nextRedoReturnTarget(unsafeAsset), {
    returnPath: "darkroom/edits/icon_v2.png",
    parentTake: "scratch:assets/icon.png",
  });
});

test("redo prompt, send payload, and new-take brief carry returnPath and parentTake", () => {
  const prompt = formatDarkroomRedoPrompt({
    returnPath: "art/hero/knight_v3.png",
    parentTake: "generated:art/hero/knight_v2.png",
    overallNote: "Sharper silhouette",
    markdown: payload.markdown,
  });
  assert.match(prompt, /Sharper silhouette/);
  assert.match(prompt, /Return target: art\/hero\/knight_v3\.png/);
  assert.match(prompt, /Parent take: generated:art\/hero\/knight_v2\.png/);
  assert.match(prompt, /manifest\.json/);
  assert.ok(prompt.endsWith(payload.markdown));

  const sent = assembleDarkroomSendPayload(payload, {
    returnPath: "art/hero/knight_v3.png",
    parentTake: "generated:art/hero/knight_v2.png",
  });
  assert.equal(sent.returnPath, "art/hero/knight_v3.png");
  assert.equal(sent.parentTake, "generated:art/hero/knight_v2.png");
  assert.match(sent.text, /Return target: art\/hero\/knight_v3\.png/);
  assert.match(sent.text, /Parent take: generated:art\/hero\/knight_v2\.png/);
  assert.equal(sent.images.length, payload.crops.length + 1);

  const brief = assembleNewTakeBrief(
    "Knight",
    { path: "art/hero/knight_v2.png", manifest: { source: "generated" } },
    "brighter visor",
    1,
    { returnPath: "art/hero/knight_v3.png", parentTake: "generated:art/hero/knight_v2.png" },
  );
  assert.match(brief, /Return target: art\/hero\/knight_v3\.png/);
  assert.match(brief, /Parent take: generated:art\/hero\/knight_v2\.png/);
  assert.match(brief, /Tweak: brighter visor/);
});

test("active redo arrival matching and auto-select merge keep earlier takes intact", () => {
  const baseTake = { path: "art/hero/knight.png", manifest: { source: "generated" } };
  const redo = {
    subjectId: "hero-knight",
    subjectTitle: "Knight",
    parentTake: "generated:art/hero/knight.png",
    returnPath: "art/hero/knight_v2.png",
    knownKeys: ["generated:art/hero/knight.png"],
    sentAt: 1000,
  };

  assert.equal(isRedoWaitingForCard([redo], { id: "hero-knight", takes: [baseTake] }), true);
  assert.equal(isRedoWaitingForCard([redo], { id: "other", takes: [baseTake] }), true);
  assert.equal(isRedoWaitingForCard([redo], { id: "other", takes: [{ path: "art/other.png" }] }), false);

  // Pruned or already-known takes do not trigger arrival.
  const prunedTarget = { path: "art/hero/knight_v2.png", manifest: { source: "generated", pruned: true } };
  assert.equal(findArrivedRedoTake(redo, [baseTake, prunedTarget]), undefined);

  // Exact returnPath wins over another take with matching parentTake.
  const fallbackTake = {
    path: "art/hero/knight_alt.png",
    manifest: { source: "generated", parentTake: "generated:art/hero/knight.png" },
  };
  const exactTake = {
    path: "art/hero/knight_v2.png",
    manifest: { source: "generated" },
  };
  assert.equal(findArrivedRedoTake(redo, [baseTake, fallbackTake, exactTake]), exactTake);
  assert.equal(findArrivedRedoTake(redo, [baseTake, fallbackTake]), fallbackTake);

  // resolveActiveRedos clears arrived redos while keeping unrelated pending redos.
  const pendingRedo = {
    subjectId: "prop-lamp",
    subjectTitle: "Lamp",
    parentTake: "generated:art/props/lamp.png",
    returnPath: "art/props/lamp_v2.png",
    knownKeys: ["generated:art/props/lamp.png"],
    sentAt: 1001,
  };
  const resolved = resolveActiveRedos([redo, pendingRedo], [baseTake, exactTake]);
  assert.deepEqual(resolved.waiting, [pendingRedo]);
  assert.deepEqual(resolved.arrived, [{ redo, take: exactTake, exact: true }]);

  // Fallback: a metadata-less take arriving for the same subject card clears waiting without exact highlight.
  const legacyTake = { path: "art/other-case/knight_v3.png", manifest: { source: "generated" } };
  const subjectCards = [{ id: "hero-knight", takes: [baseTake, legacyTake] }];
  const fallbackResolved = resolveActiveRedos([redo, pendingRedo], [baseTake, legacyTake], subjectCards);
  assert.deepEqual(fallbackResolved.waiting, [pendingRedo]);
  assert.deepEqual(fallbackResolved.arrived, [{ redo, take: legacyTake, exact: false }]);

  // Merging the arrived take appends it without dropping earlier takes or duplicating.
  const merged = mergeArrivedTakeKeys(["generated:art/hero/knight.png"], "generated:art/hero/knight_v2.png");
  assert.deepEqual(merged, ["generated:art/hero/knight.png", "generated:art/hero/knight_v2.png"]);
  assert.deepEqual(mergeArrivedTakeKeys(merged, "generated:art/hero/knight_v2.png"), merged);
});
