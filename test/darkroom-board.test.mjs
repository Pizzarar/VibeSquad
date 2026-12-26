import assert from "node:assert/strict";
import { test } from "node:test";
import {
  boardKind, pieceName, withoutDoubles, addMissingSlot, ASKED_TTL_MS, assetStatus, buildSubjects, cleanupTakeLabel, filterAudioTracks, filterSubjects, loadAskedSlots, loadMissingSlots, markSlotsAsked, mergeMissingSlots, parseMissingSlots,
  otherPrunableTakes, removeMissingSlot, saveMissingSlots, slotsWithoutArt, subjectTitle, switchTake, formatTakeChipLabel, takeLabel, takeLabels, unresolvedSlots, clearAskedSlots, isBeingPainted, isBoardArt, keptTake, takeAskId, takesToRelease, waitingTakeId,
} from "../src/darkroomBoard.ts";
import { assetKey, formatAudioTime, indexGeneratedMedia, indexMedia, partitionDarkroomAudio } from "../src/darkroomLogic.ts";

const project = (path) => indexMedia([path])[0];
const generated = (name, manifest = {}) => indexGeneratedMedia([{
  source: "generated", unit: "D4", name, path: "art/D4/" + name, ...manifest,
}])[0];

test("normalizes legacy naming and collapses takes by stem within generated units", () => {
  assert.equal(subjectTitle("AI_gemini_2026-12-15_Dockmaster_Boss_v04_r3_duet.PNG"), "Dockmaster Boss");
  assert.equal(subjectTitle("bunker-hall_r2_codex.webp"), "Bunker Hall");
  assert.equal(subjectTitle("buddyBust_claude.png"), "Buddy Bust");
  assert.equal(subjectTitle("buddyBust_antigravity-cli_Qwen_r2.png"), "Buddy Bust");
  assert.equal(subjectTitle("buddyBust_Antigravity (Gemini).png"), "Buddy Bust");
  const takes = [generated("boss_v1.png"), generated("Boss_r2_gemini.png"),
    generated("boss.png", { unit: "D8", path: "art/D8/boss.png" }),
    project("art/AI_codex_2026-04-05_Boss_v3.png"), project("assets/boss_claude.png")];
  const cards = buildSubjects(takes);
  assert.equal(cards.length, 3);
  assert.deepEqual(cards.map((card) => card.takes.length).sort(), [1, 2, 2]);
  assert.ok(cards.every((card) => card.title === "Boss"));
  assert.ok(cards.some((card) => card.buckets.Good?.length && card.buckets["Needs Review"]?.length));
});

test("disambiguates duplicate take labels without changing unique labels", () => {
  const takes = [
    generated("boss_r1_gemini.png"),
    generated("boss_r2_gemini.png"),
    generated("boss_r3_codex.png"),
    generated("boss_r4.png", { takeLabel: "Gemini #1" }),
  ];
  assert.deepEqual(takeLabels(takes.slice(0, 3)), ["Gemini #1", "Gemini #2", "Codex"]);
  assert.deepEqual(takeLabels(takes), ["Gemini #2", "Gemini #3", "Codex", "Gemini #1"]);
  assert.equal(formatTakeChipLabel("r2", 1), "Take 2 · redo 2");
  assert.equal(formatTakeChipLabel("r2 #1", 1), "Take 2 · redo 2 #1");
  assert.equal(formatTakeChipLabel("Gemini #2", 1), "Gemini #2");
});

test("labels Cleanup choices with a short take name, version and size", () => {
  const gemini = generated("AI_gemini_2026-12-01_Boss_r2.png", { size: 184 * 1024 });
  assert.equal(cleanupTakeLabel(gemini), "Gemini · r2 · 184 KB");
  assert.equal(cleanupTakeLabel(gemini, "Gemini #2"), "Gemini #2 · r2 · 184 KB");
  assert.equal(cleanupTakeLabel(generated("boss_v3.png", { size: 210 * 1024 })), "r3 · 210 KB");
  assert.equal(cleanupTakeLabel(generated("scratch-second.webm", { size: 210 * 1024 })), "scratch-second.webm · 210 KB");
});

test("buckets live, persisted, promoted, scratch and pruned takes", () => {
  const draft = generated("draft.png");
  const frame = project("art/frame.png");
  const scratch = generated("find.png", { source: "scratch" });
  const cases = [
    [draft, "Needs Review"], [frame, "Good"],
    [generated("wip.png", { verdict: "WIP" }), "Needs Review"],
    [generated("review.png", { verdict: "NEEDS_REVIEW" }), "Needs Review"],
    [generated("pass.png", { verdict: "PASS" }), "Good"],
    [generated("promoted.png", { promotedTo: frame.path }), "Good"],
    [generated("rejected.png", { verdict: "REJECTED" }), "Old / Cleanup"],
    [generated("failed.png", { verdict: "FAIL" }), "Old / Cleanup"],
    [generated("pruned.png", { verdict: "PASS", pruned: true }), "Old / Cleanup"],
    [{ ...draft, path: "docs/ux-review/shot.png" }, "Old / Cleanup"],
    [scratch, "Old / Cleanup"],
  ];
  for (const [asset, tab] of cases) assert.equal(assetStatus(asset), tab, asset.path);
  assert.equal(assetStatus(scratch, { [assetKey(scratch)]: "PASS" }), "Good");
  assert.equal(assetStatus(frame, { [assetKey(frame)]: "REJECTED" }), "Old / Cleanup");
});

test("searches raw names, persisted verdicts and metadata, and sorts and filters subjects", () => {
  const alpha = generated("alpha_r2.png", { kind: "cast", lane: "lighttable", provider: "Gemini", model: "model name", agent: "artist",
    tags: ["rim light"], prompt: "Snowy pass", layer: "foreground", anchorRef: "anchor-id", takeLabel: "dusk",
    round: 2, modifiedAt: "2025-12-01" });
  const zeta = generated("zeta.png", { kind: "office", modifiedAt: "2026-12-01" });
  const verdicts = { [assetKey(alpha)]: "NEEDS_REVIEW" };
  const subjects = buildSubjects([alpha, zeta], verdicts);
  for (const search of ["ALPHA", alpha.path, "lighttable", "cast", "gemini", "model name", "artist", "rim light", "snowy pass",
    "foreground", "anchor-id", "dusk", "r2", "needs_review"]) {
    assert.deepEqual(filterSubjects(subjects, "Needs Review", { search, verdicts }).map(({ asset }) => asset), [alpha]);
  }
  assert.equal(filterSubjects(subjects, "Needs Review", { kind: "office" })[0].asset, zeta);
  assert.equal(filterSubjects(subjects, "Needs Review", { sort: "Newest" })[0].asset, zeta);
  assert.equal(filterSubjects(subjects, "Needs Review", { sort: "Name" })[0].asset, alpha);
  const approved = buildSubjects([zeta, alpha, generated("alpha_v3.png")], {
    [assetKey(alpha)]: "PASS", [assetKey(zeta)]: "PASS",
  });
  assert.equal(filterSubjects(approved, "Good", { sort: "Needs Review" })[0].asset, alpha);
});

test("merges optional plans and project-local slots, and resolves only matching approved work", () => {
  const data = new Map();
  const storage = { getItem: (key) => data.get(key), setItem: (key, value) => data.set(key, value) };
  const planned = parseMissingSlots({ slots: [{ title: "Boss", unit: "D4", kind: "cast", notes: "Wear a cap" },
    { title: "Hall" }, { title: "  " }, null] });
  const [boss, hall] = planned;
  assert.equal(boss.brief, "Wear a cap");
  assert.equal(planned.length, 2);
  assert.deepEqual(parseMissingSlots({}), []);
  assert.deepEqual(loadMissingSlots("a", storage), []);
  saveMissingSlots("a", storage, [{ ...hall, brief: "Local note" }]);
  const [extras] = parseMissingSlots([{ title: "New slot" }]);
  assert.equal(addMissingSlot("a", storage, extras).length, 2);
  const merged = mergeMissingSlots(planned, loadMissingSlots("a", storage));
  assert.deepEqual(merged.map(({ title }) => title), ["Boss", "Hall", "New slot"]);
  assert.equal(merged[1].brief, "Local note");
  assert.deepEqual(loadMissingSlots("b", storage), []);
  assert.equal(removeMissingSlot("a", storage, hall.id).length, 1);
  const candidates = [generated("Boss_r1.png", { kind: "cast" }),
    generated("Boss.png", { unit: "wrong", verdict: "PASS" }), project("canon/hall.png")];
  assert.deepEqual(unresolvedSlots(merged, buildSubjects(candidates)).map(({ title }) => title), ["Boss", "New slot"]);
  assert.deepEqual(unresolvedSlots(merged, buildSubjects(candidates, { [assetKey(candidates[0])]: "PASS" })), [extras]);
  storage.setItem("vs.darkroom.slots:a", "{");
  assert.deepEqual(loadMissingSlots("a", storage), []);
});

test("take labels derive from explicit labels, providers, models, rounds and paths", () => {
  const cases = [
    [generated("boss.png", { provider: "google-gemini" }), "Gemini"],
    [generated("boss.png", { provider: "openai", model: "gpt-5-codex" }), "Codex"],
    [generated("boss.png", { provider: "antigravity-cli" }), "Antigravity (Gemini)"],
    [generated("boss.png", { takeLabel: " antigravity (gemini) " }), "Antigravity (Gemini)"],
    [project("art/boss_qwen.png"), "Qwen"],
    [generated("boss.png", { takeLabel: " duet ", provider: "gemini" }), "Duet"],
    [generated("boss.png", { promotedTo: "art/boss.png" }), "Canon"],
    [generated("boss.png", { round: 4 }), "r4"],
    [project("art/canon/boss.png"), "Canon"],
    [project("art/AI_claude_2026-12-14_Boss_v2.png"), "Claude"],
    [project("art/boss_r7.png"), "r7"],
  ];
  for (const [asset, label] of cases) assert.equal(takeLabel(asset, 0), label);
});

test("cutting between takes keeps the exact displayed viewport", () => {
  const takes = [generated("boss_r1.png"), generated("boss_r2.png")];
  const camera = { scale: 1.637, x: -217.44, y: 19.2 };
  const next = switchTake(takes, 1, camera);
  assert.equal(next.key, assetKey(takes[1]));
  assert.equal(next.viewport, camera);
  assert.equal(switchTake(takes, 0, next.viewport).viewport, camera);
  assert.equal(switchTake(takes, 2, camera), undefined);
});

test("prune candidates exclude the selected, project, pinned and pruned takes", () => {
  const selected = generated("boss_r1.png");
  const losing = generated("boss_r2.png");
  const scratch = generated("boss_r3.png", { source: "scratch" });
  const takes = [selected, losing, scratch, project("art/boss_r4.png"),
    generated("boss_r5.png", { pruned: true }), generated("boss_r6.png", { pinned: true }),
    generated("boss_r7.png", { source: "repo-scratch" })];
  assert.deepEqual(otherPrunableTakes(takes, assetKey(selected)), [losing, scratch]);
});

test("separates playable audio from visual subjects and ignores pruned audio", () => {
  const items = indexMedia(["art/Frame.png", "art/Frame.mp3", "art/Short.wav", "art/Loop.OGG",
    "art/Switch.m4a", "art/Fade.flac", "art/Intro.aac", "art/Scene.webm"]);
  const metadataAudio = generated("unexpected.png", { mediaKind: "audio" });
  const prunedAudio = generated("deleted.mp3", { pruned: true });
  const { visual, audio } = partitionDarkroomAudio([...items, metadataAudio, prunedAudio]);
  assert.deepEqual(buildSubjects(visual).map(({ title }) => title), ["Frame", "Scene"]);
  assert.deepEqual(audio.map(({ name }) => name),
    ["Fade.flac", "Frame.mp3", "Intro.aac", "Loop.OGG", "Short.wav", "Switch.m4a", "unexpected.png"]);
  assert.equal(partitionDarkroomAudio([{ ...visual[0], mediaKind: "audio" }]).audio.length, 1);
});

test("searches audio by display title, path, and source, and formats playback time", () => {
  const tracks = [project("art/quiet_night.wav"), generated("dock-music.ogg")];
  assert.deepEqual(filterAudioTracks(tracks, " Quiet Night "), [tracks[0]]);
  assert.deepEqual(filterAudioTracks(tracks, "D4/dock-music"), [tracks[1]]);
  assert.deepEqual(filterAudioTracks(tracks, "generated"), [tracks[1]]);
  assert.deepEqual(filterAudioTracks(tracks, "missing"), []);
  assert.deepEqual([NaN, Infinity, -2, 0, 9.9, 60, 100].map(formatAudioTime),
    ["0:00", "0:00", "0:00", "0:00", "0:09", "1:00", "1:40"]);
});

test("a slot whose take is waiting for review is not counted as having no art", () => {
  const slots = [
    { id: "a", title: "Night Pilot", unit: "D4" },
    { id: "b", title: "North Gate", unit: "D4" },
    { id: "c", title: "Night Pilot", unit: "D5" },
  ];
  const subjects = buildSubjects([generated("night_pilot.png")], {});
  assert.deepEqual(slotsWithoutArt(slots, subjects).map(({ id }) => id), ["b", "c"]);
  assert.deepEqual(slotsWithoutArt([], subjects), []);
});

test("asked-for slots survive a reload, expire, and ignore damaged storage", () => {
  const data = new Map();
  const storage = { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  assert.deepEqual(loadAskedSlots("p", storage), {});
  markSlotsAsked("p", storage, ["a"], 1000);
  markSlotsAsked("p", storage, ["b"], 2000);
  assert.deepEqual(loadAskedSlots("p", storage, 3000), { a: 1000, b: 2000 });
  assert.deepEqual(loadAskedSlots("other", storage, 3000), {});
  assert.deepEqual(loadAskedSlots("p", storage, 1000 + ASKED_TTL_MS), { b: 2000 });
  for (const broken of ["{", "[]", "null", '{"a":"soon"}']) {
    for (const key of data.keys()) data.set(key, broken);
    assert.deepEqual(loadAskedSlots("p", storage, 3000), {});
  }
});

test("a request is forgotten once its art is here, and a new take is waited for until there is one more", () => {
  const data = new Map();
  const storage = { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  markSlotsAsked("p", storage, ["a", "b"], 1000);
  assert.deepEqual(clearAskedSlots("p", storage, ["a", "never"], 2000), { b: 1000 });
  assert.deepEqual(loadAskedSlots("p", storage, 2000), { b: 1000 });
  const [one] = buildSubjects([generated("boss_r1.png")]);
  const [two] = buildSubjects([generated("boss_r1.png"), generated("boss_r2.png")]);
  const asked = { [takeAskId(one)]: 1000 };
  assert.equal(waitingTakeId(one, asked), takeAskId(one));
  assert.equal(waitingTakeId(two, asked), undefined);
  assert.equal(waitingTakeId(one, {}), undefined);
});

test("painting needs a running painter whose job names the piece", () => {
  const painter = (over) => ({ status: "running", title: "Art Painter", labels: { job: "north-gate and lamp" }, ...over });
  assert.equal(isBeingPainted({ title: "North Gate" }, [painter()]), true);
  assert.equal(isBeingPainted({ title: "Gate" }, [painter({ labels: {}, title: "Floodgates" })]), false);
  assert.equal(isBeingPainted({ title: "North Gate" }, [painter({ status: "idle" })]), false);
  assert.equal(isBeingPainted({ title: "North Gate" }, [painter({ queued: { ahead: 1 } })]), false);
  assert.equal(isBeingPainted({ title: "!!" }, [painter()]), false);
  assert.equal(isBeingPainted({ title: "North Gate" }, []), false);
});

test("a subject keeps one take: the pick wins over art that is only good by default", () => {
  const file = project("art/boss.png");
  const first = generated("boss_r1.png", { verdict: "PASS" });
  const second = generated("boss_r2.png", { verdict: "NEEDS_REVIEW" });
  const [card] = buildSubjects([file, first, second]).filter(({ takes }) => takes.includes(first));
  assert.equal(keptTake(card), first);
  assert.deepEqual(takesToRelease(card, second), [first]);
  assert.deepEqual(takesToRelease(card, first), []);
  const [loose] = buildSubjects([file]);
  assert.equal(keptTake(loose), file);
  assert.deepEqual(takesToRelease(loose, second), [], "a project file with no mark is left alone");
  assert.equal(keptTake(buildSubjects([second])[0]), undefined);
});

test("evidence pictures are not art the project needs, unless someone judged them", () => {
  assert.equal(isBoardArt(project("docs/ux-usa93/home.png")), false);
  assert.equal(isBoardArt(project("artifacts/run/home.png")), false);
  assert.equal(isBoardArt(project("docs/art/boss.png")), true);
  assert.equal(isBoardArt(project("public/ui/icon.png")), true);
  assert.equal(isBoardArt(generated("docs/home.png")), true);
  assert.equal(isBoardArt(project("docs/home.png"), { "project:docs/home.png": "PASS" }), true);
});

test("a picture is shelved by what it shows, not by the folder it was made in", () => {
  assert.equal(boardKind(project("art/items/item.energy_drink.png")), "item");
  assert.equal(boardKind(project("assets/traders/v2/doc.png")), "traders");
  assert.equal(boardKind(project("assets/img/lamp.png")), "image");
  assert.equal(boardKind(generated("boss.png", { kind: "cast" })), "cast");
  assert.equal(boardKind(project("art/portraits/AI_gemini_2026-11-18_p2_contact_sheet.png")), "contact sheet");
  assert.equal(boardKind(project("art/HARBOR_PS2/scav_aim.png")), "harbor");
  assert.equal(boardKind(project("public/ui/station-icons-b/attach.png")), "station icons");
  assert.equal(boardKind(project("art/raid_sprite/guard_poses.png")), "sprite");
  assert.equal(boardKind(project("scratch/h1c-v4/face.png")), "image");
  assert.equal(boardKind(project("public/office/roof-dark.png")), "ui");
  assert.equal(boardKind(project("public/ui/u3/chip-dark.png")), "ui");
  assert.equal(boardKind(project("public/ui/busts/lead.png")), "busts");
  assert.equal(boardKind(project("art/office/desk.png")), "office");
});

test("piece names drop the shelf word and keep plain names as they are", () => {
  assert.equal(pieceName("Item.Energy Drink"), "Energy Drink");
  assert.equal(pieceName("Guide Clerk"), "Guide Clerk");
  assert.equal(pieceName(""), "");
});

test("the bigger copy of a picture is not a second piece, unless it is the only one", () => {
  const paths = (list) => withoutDoubles(list.map(project)).map((asset) => asset.path);
  assert.deepEqual(paths(["art/lamp.png", "art/lamp@2x.png", "art/sign@2x.png"]), ["art/lamp.png", "art/sign@2x.png"]);
  assert.deepEqual(paths([]), []);
});

test("verdictWords clarifies REMOVED is hidden rather than trashed or deleted", async () => {
  const { verdictWords } = await import("../src/darkroomBoard.ts");
  assert.equal(verdictWords("REMOVED"), "Removed (hidden)");
  assert.equal(verdictWords("pruned"), "Deleted");
});
