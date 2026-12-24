import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { barPieces, FINISHED_FOLD_KEY, foldedLabel, leadPiece, MORE_FOLD_KEY, pieceUnit, piecesDomId, plural, readFold, rowsThatFit, shownPieces, splitGroups, writeFold } from "../src/featureGanttOrder.ts";
import { groupCategory } from "../src/featureGroups.ts";

const pieces = (...states) => states.map((state, i) => ({ key: `p${i}`, state }));
const group = (...states) => ({ pieces: pieces(...states) });
const keys = list => list.map(x => x.key);

test("rowsThatFit: all rows when they fit, else room is kept for the line that counts the rest", () => {
  const o = { rowHeight: 42, lineHeight: 28, min: 3 };
  assert.equal(rowsThatFit({ ...o, total: 5, room: 210 }), 5, "exactly fits, no line needed");
  assert.equal(rowsThatFit({ ...o, total: 6, room: 210 }), 4, "210 - 28 leaves four rows, not five");
  assert.equal(rowsThatFit({ ...o, total: 20, room: 0 }), 3, "a very short window still shows a few");
  assert.equal(rowsThatFit({ ...o, total: 20, room: -300 }), 3);
  assert.equal(rowsThatFit({ ...o, total: 2, room: -300 }), 2, "never more rows than there are");
  assert.equal(rowsThatFit({ ...o, total: 0, room: 100 }), 0);
});

test("splitGroups: the first ones show, the picked one always shows, and nothing is lost", () => {
  const all = ["a", "b", "c", "d", "e"].map(key => ({ key }));
  const at = (limit, keep) => { const s = splitGroups(all, limit, keep); return [keys(s.shown).join(""), keys(s.folded).join("")]; };
  assert.deepEqual(at(3, null), ["abc", "de"]);
  assert.deepEqual(at(3, "b"), ["abc", "de"]);
  assert.deepEqual(at(3, "e"), ["abe", "cd"], "a picked one further down takes the last place");
  assert.deepEqual(at(3, "gone"), ["abc", "de"]);
  assert.deepEqual(at(9, "e"), ["abcde", ""]);
  assert.deepEqual(at(0, "e"), ["", "abcde"]);
  assert.deepEqual(splitGroups([], 3, null), { shown: [], folded: [] });
});

test("barPieces: built, building, needs attention, idle, not started, and equal states keep their order", () => {
  const list = pieces("notStarted", "idle", "building", "built", "waiting", "live", "frozen", "neverStarted", "built");
  assert.deepEqual(barPieces(list).map(p => p.state), ["live", "built", "built", "building", "waiting", "frozen", "neverStarted", "idle", "notStarted"]);
  assert.deepEqual(keys(barPieces(list)).slice(1, 3), ["p3", "p8"]);
  assert.equal(list[0].state, "notStarted", "the list passed in is not reordered");
});

test("leadPiece: waiting on the owner speaks first, then what stopped, then what is moving", () => {
  assert.equal(leadPiece(pieces("live", "building", "frozen", "waiting")).state, "waiting");
  assert.equal(leadPiece(pieces("live", "building", "neverStarted")).state, "neverStarted");
  assert.equal(leadPiece(pieces("built", "notStarted", "building")).state, "building");
  assert.equal(leadPiece(pieces("live", "live")).key, "p0");
  assert.equal(leadPiece([]), null);
});

test("shownPieces: built ones give way first, the picked one always shows, bar order stays", () => {
  const list = pieces("built", "built", "built", "building", "notStarted");
  assert.equal(shownPieces(list, 5).length, 5);
  assert.deepEqual(keys(shownPieces(list, 3)), ["p0", "p3", "p4"]);
  assert.deepEqual(keys(shownPieces(list, 3, "p2")), ["p2", "p3", "p4"]);
  assert.deepEqual(keys(shownPieces(list, 3, "gone")), ["p0", "p3", "p4"]);
  assert.deepEqual(shownPieces([], 3), []);
});

test("pieceUnit: the recorded unit of a piece, or none", () => {
  assert.equal(pieceUnit({ key: "feat:x#w-1", rowKey: "feat:x" }), "w-1");
  assert.equal(pieceUnit({ key: "unit:w-2", rowKey: "promise:p" }), "w-2");
  assert.equal(pieceUnit({ key: "work:w-3", rowKey: "work:w-3" }), "w-3");
  assert.equal(pieceUnit({ key: "feat:x", rowKey: "feat:x" }), "");
  assert.equal(pieceUnit({ key: "agent:rn-1", rowKey: null }), "");
});

test("groupCategory: one count per feature, the owner's part first", () => {
  assert.equal(groupCategory(group("building", "frozen", "waiting")), "waiting");
  assert.equal(groupCategory(group("building", "frozen")), "frozen");
  assert.equal(groupCategory(group("built", "neverStarted")), "frozen");
  assert.equal(groupCategory(group("built", "building")), "moving");
  assert.equal(groupCategory(group("built", "live")), "builtNotLive");
  assert.equal(groupCategory(group("built", "notStarted")), "planned");
  assert.equal(groupCategory(group("idle")), "planned");
  assert.equal(groupCategory(group()), "planned", "no pieces is not built");
});

test("foldedLabel: says what is inside, most urgent first, and leaves out what is not there", () => {
  assert.equal(foldedLabel([group("notStarted"), group("frozen"), group("idle")]), "3 more features: 1 frozen · 2 planned");
  assert.equal(foldedLabel([group("waiting")]), "1 more feature: 1 waiting on you");
  assert.equal(plural(1, "piece"), "1 piece");
  assert.equal(plural(0, "piece"), "0 pieces");
});

test("folds: closed until opened, remembered apart, and a blocked store changes nothing", () => {
  const map = new Map();
  const store = () => ({ getItem: k => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) });
  assert.equal(readFold(store, MORE_FOLD_KEY), false);
  writeFold(store, MORE_FOLD_KEY, true);
  assert.equal(readFold(store, MORE_FOLD_KEY), true);
  assert.equal(readFold(store, FINISHED_FOLD_KEY), false, "each fold has its own memory");
  writeFold(store, MORE_FOLD_KEY, false);
  assert.equal(readFold(store, MORE_FOLD_KEY), false);
  const blocked = () => { throw new Error("SecurityError"); };
  assert.equal(readFold(blocked, MORE_FOLD_KEY), false);
  assert.doesNotThrow(() => writeFold(blocked, MORE_FOLD_KEY, true));
});

test("piecesDomId: no spaces or colons, and no two keys share one", () => {
  const all = ["feature:new look", "feature:new_look", "feature:new-look", "feature:new_20_look", "promise:új é", "feature:"];
  const ids = all.map(piecesDomId);
  for (const id of ids) assert.match(id, /^fg-pieces-[A-Za-z0-9_]*$/);
  assert.equal(new Set(ids).size, all.length);
});
