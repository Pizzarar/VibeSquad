// Tests for span-aware JSON editing (A1), reference-checked remove/reorder (A2), and lstat-safe undo (A3).
// All fixture names and text are fictional (no real game content).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyJsonEdits, JsonSpanError, parseJsonSpans } from "../server/storybook/json-span.mjs";
import { authorFor, scanCodeReferences } from "../server/storybook/author.mjs";
import { makeFakeRepo } from "./storybook-fake-repo.mjs";

const NOW = () => new Date("2026-12-26T12:00:00Z");
const wtPathFor = (wtRoot) => (_repo, branch) => path.join(wtRoot, branch.replace(/[^a-z0-9._-]+/gi, "-"));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function tmpRoot(prefix = "vs-json-span-") {
  const base = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}

function changedLineNumbers(before, after) {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  const maxLen = Math.max(a.length, b.length);
  const changed = [];
  for (let i = 0; i < maxLen; i++) {
    if (a[i] !== b[i]) changed.push(i + 1);
  }
  return changed;
}

function lineDiffCount(before, after) {
  // Count lines only in before or only in after (multiset diff) so an insert/delete doesn't shift-penalize untouched lines.
  const counts = new Map();
  for (const line of before.split(/\r?\n/)) counts.set(line, (counts.get(line) ?? 0) + 1);
  let added = 0;
  for (const line of after.split(/\r?\n/)) {
    const c = counts.get(line) ?? 0;
    if (c > 0) counts.set(line, c - 1);
    else added++;
  }
  let removed = 0;
  for (const c of counts.values()) removed += c;
  return { added, removed };
}

test("A1: json-span preserves 1.0 floats, \\u escapes, tabs, CRLF, brace spacing, and missing final newline", () => {
  const raw = [
    "{",
    '\t"keep_float": 1.0,',
    '\t"keep_esc": "caf\\u00e9",',
    '\t"tight": {"a": 1, "b": 2.0},',
    '\t"loose": { "x": 1.0, "y": 2 },',
    '\t"target": { "name": "old", "ratio": 1.0 }',
    "}",
  ].join("\r\n"); // intentionally NO trailing newline

  const expected = JSON.parse(raw);
  expected.target.name = "new";

  const out = applyJsonEdits(raw, [{ op: "set", path: ["target", "name"], value: "new" }], expected);
  assert.ok(out.includes('\t"keep_float": 1.0,\r\n'));
  assert.ok(out.includes('\t"keep_esc": "caf\\u00e9",\r\n'));
  assert.ok(out.includes('\t"tight": {"a": 1, "b": 2.0},\r\n'));
  assert.ok(out.includes('\t"loose": { "x": 1.0, "y": 2 },\r\n'));
  assert.ok(out.includes('\t"target": { "name": "new", "ratio": 1.0 }'));
  assert.equal(out.endsWith("\n"), false, "missing final newline preserved");
  assert.deepEqual(changedLineNumbers(raw, out), [6]);
});

test("A1: json-span refuses duplicate keys, invalid JSON, and mismatched verification", () => {
  assert.throws(
    () => parseJsonSpans('{"a": 1, "nested": {"x": 1, "x": 2}}'),
    (e) => e instanceof JsonSpanError && /duplicate key "x"/i.test(e.message),
  );
  assert.throws(
    () => applyJsonEdits('{"a": 1, "b": }', []),
    (e) => e instanceof JsonSpanError && /cannot be edited safely/i.test(e.message),
  );
  assert.throws(
    () => applyJsonEdits('{"a": 1}', [{ op: "set", path: ["a"], value: 2 }], { a: 999 }),
    (e) => e instanceof JsonSpanError && /did not match/i.test(e.message),
  );
});

test("A1: author actions preserve mixed style, 1.0, escapes, CRLF, file mode, and undo restores exact bytes", async () => {
  const fake = makeFakeRepo();
  const wtRoot = tmpRoot("vs-span-wt-");
  try {
    const questText = [
      "{",
      '  "meta": {"version": 1.0, "note": "caf\\u00e9"},',
      '  "questlines": {',
      '    "popper": {',
      '      "steps": [',
      '        {"id": "popper_1", "title": "First", "story": "Line one.", "task": {"type": "deliver", "item_id": "broken_item", "qty": 1}, "rep": 1.0},',
      '        { "id": "popper_2", "title": "Second", "story": "Line two.", "task": { "type": "kill", "enemy_id": "raider", "location": "pier", "qty": 2 }, "rep": 0.5 }',
      "      ]",
      "    }",
      "  }",
      "}",
    ].join("\r\n") + "\r\n";

    const locText = [
      "[",
      '  {"id": "pier", "display_name": "Old Pier", "default_raid_seconds": 600.0, "enemy_pool": [{"id": "rat", "tier": 1, "min_time_seconds": 0, "max_time_seconds": 600.0, "weight": 1.0}]},',
      '  { "id": "quay", "display_name": "Fog Quay", "default_raid_seconds": 600.0, "boss": {"enemy_id": "rat", "hp": 100.0}, "enemy_pool": [] }',
      "]",
    ].join("\r\n");

    const relText = [
      "{",
      '  "traders": {',
      '    "popper": {',
      '      "rivals": [],',
      '      "lines": {',
      '        "wary": "Watch the pier.",',
      '        "warm": "Good haul.\\u0021"',
      "      }",
      "    }",
      "  }",
      "}",
    ].join("\n") + "\n";

    const tradersText = [
      "{",
      '  "traders": {',
      '    "popper": {"display_name": "Popper", "description": "Ammo dealer.", "level_0": true, "sell_ratio": 0.50, "static_stock": [], "rotating_pool": []}',
      "  }",
      "}",
    ].join("\n") + "\n";

    const squadText = [
      "{",
      '  "members": [',
      '    {"id": "scout", "callsign": "Scout", "name": "Scout", "bio": "Lookout.", "trait_text": "", "key": "", "size": 0.0, "unlock": ""}',
      "  ]",
      "}",
    ].join("\n") + "\n";

    const qlPath = path.join(fake.origin, "data/questlines.json");
    const locPath = path.join(fake.origin, "data/locations.json");
    const relPath = path.join(fake.origin, "data/trader_relations.json");
    const trPath = path.join(fake.origin, "data/traders.json");
    const sqPath = path.join(fake.origin, "data/squad.json");
    fs.writeFileSync(qlPath, questText, "utf8");
    fs.chmodSync(qlPath, 0o755);
    fs.writeFileSync(locPath, locText, "utf8");
    fs.writeFileSync(relPath, relText, "utf8");
    fs.writeFileSync(trPath, tradersText, "utf8");
    fs.writeFileSync(sqPath, squadText, "utf8");
    fs.writeFileSync(path.join(fake.origin, "data/items.json"), JSON.stringify({ items: [{ id: "scrap_metal" }, { id: "lantern" }] }), "utf8");
    fs.writeFileSync(path.join(fake.origin, "data/enemies.json"), JSON.stringify({ enemies: { rat: {}, raider: {} } }), "utf8");
    git(fake.origin, "add", "data");
    git(fake.origin, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "mixed style fixtures");
    git(fake.clone, "fetch", "-q", "origin");
    git(fake.clone, "merge", "--ff-only", "-q", "origin/main");

    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    const readRaw = (wt, rel) => fs.readFileSync(path.join(wt, rel), "utf8");
    const modeOf = (wt, rel) => fs.lstatSync(path.join(wt, rel)).mode & 0o777;

    // 1. quest-step-add
    const initBranch = "storybook/review-2026-12-26";
    const rAdd = await api.mutate({ action: "quest-step-add", trader: "popper", id: "popper_3", title: "Third", story: "Carry lanterns.", task: { type: "deliver", item_id: "lantern", qty: 2 }, rep: 0.25 });
    const wt = wtPathFor(wtRoot)(fake.clone, rAdd.branch);
    const afterAdd = readRaw(wt, "data/questlines.json");
    assert.ok(afterAdd.includes('"version": 1.0, "note": "caf\\u00e9"'));
    assert.ok(afterAdd.includes('"rep": 1.0},'));
    assert.ok(afterAdd.includes('\r\n'));
    const editMode = modeOf(wt, "data/questlines.json");
    assert.equal(Boolean(editMode & 0o100), true, "executable bit preserved on edit");
    assert.equal(rAdd.branch, initBranch);
    assert.deepEqual(lineDiffCount(questText, afterAdd), { added: 2, removed: 1 });
    await api.mutate({ action: "undo", commit: rAdd.committed });
    assert.equal(readRaw(wt, "data/questlines.json"), questText, "undo restores exact original bytes for step-add");
    assert.equal(Boolean(modeOf(wt, "data/questlines.json") & 0o100), true, "undo preserves executable bit");
    // Also verify exact non-default mode (e.g. 0o755) is preserved identically by span editor.
    fs.chmodSync(path.join(wt, "data/questlines.json"), 0o755);
    git(wt, "update-index", "--chmod=+x", "data/questlines.json");
    const rModeCheck = await api.mutate({ action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.item_id", value: "lantern", expectedSha: git(wt, "rev-parse", "HEAD"), expectedValue: "broken_item" });
    assert.equal(modeOf(wt, "data/questlines.json"), 0o755, "exact 0o755 file mode preserved across span edit");
    await api.mutate({ action: "undo", commit: rModeCheck.committed });
    assert.equal(readRaw(wt, "data/questlines.json"), questText);

    // 2. quest-step-update
    const baseSha = git(wt, "rev-parse", "HEAD");
    const rUpd = await api.mutate({ action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.item_id", value: "scrap_metal", expectedSha: baseSha, expectedValue: "broken_item" });
    const afterUpd = readRaw(wt, "data/questlines.json");
    assert.deepEqual(changedLineNumbers(questText, afterUpd), [6]);
    assert.ok(afterUpd.includes('"rep": 1.0},'));
    await api.mutate({ action: "undo", commit: rUpd.committed });
    assert.equal(readRaw(wt, "data/questlines.json"), questText, "undo restores exact bytes for step-update");

    // 3. quest-step-reorder (checks byte preservation AND single-sentence dependencyNote in result)
    const rMove = await api.mutate({ action: "quest-step-reorder", trader: "popper", id: "popper_2", direction: "up" });
    const afterMove = readRaw(wt, "data/questlines.json");
    assert.deepEqual(changedLineNumbers(questText, afterMove), [6, 7]);
    assert.equal(rMove.result.dependencyChanges.length, 1);
    assert.equal(rMove.result.dependencyNote, '"Second" (popper_2) now comes before "First" (popper_1).');
    await api.mutate({ action: "undo", commit: rMove.committed });
    assert.equal(readRaw(wt, "data/questlines.json"), questText, "undo restores exact bytes for step-reorder");

    // 4. quest-step-remove
    const rRem = await api.mutate({ action: "quest-step-remove", trader: "popper", id: "popper_2" });
    const afterRem = readRaw(wt, "data/questlines.json");
    assert.deepEqual(lineDiffCount(questText, afterRem), { added: 1, removed: 2 });
    assert.ok(afterRem.includes('"rep": 1.0}'));
    await api.mutate({ action: "undo", commit: rRem.committed });
    assert.equal(readRaw(wt, "data/questlines.json"), questText, "undo restores exact bytes for step-remove");

    // 5. line-add and line-remove (relation)
    const rLineAdd = await api.mutate({ action: "line-add", speaker: "popper", key: "greet", text: "Need shells?" });
    const afterLineAdd = readRaw(wt, "data/trader_relations.json");
    assert.ok(afterLineAdd.includes('"warm": "Good haul.\\u0021",'));
    assert.deepEqual(lineDiffCount(relText, afterLineAdd), { added: 2, removed: 1 });
    await api.mutate({ action: "undo", commit: rLineAdd.committed });
    assert.equal(readRaw(wt, "data/trader_relations.json"), relText, "undo restores exact bytes for line-add");

    const rLineRem = await api.mutate({ action: "line-remove", speaker: "popper", key: "wary" });
    const afterLineRem = readRaw(wt, "data/trader_relations.json");
    assert.ok(afterLineRem.includes('"warm": "Good haul.\\u0021"'));
    assert.deepEqual(lineDiffCount(relText, afterLineRem), { added: 0, removed: 1 });
    await api.mutate({ action: "undo", commit: rLineRem.committed });
    assert.equal(readRaw(wt, "data/trader_relations.json"), relText, "undo restores exact bytes for line-remove");

    // 6. character-add (trader + squad)
    const rTrAdd = await api.mutate({ action: "character-add", kind: "trader", id: "warden", displayName: "Warden", description: "Keeps keys." });
    const afterTr = readRaw(wt, "data/traders.json");
    assert.ok(afterTr.includes('"sell_ratio": 0.50'));
    assert.deepEqual(lineDiffCount(tradersText, afterTr), { added: 2, removed: 1 });
    await api.mutate({ action: "undo", commit: rTrAdd.committed });
    assert.equal(readRaw(wt, "data/traders.json"), tradersText);

    const rSqAdd = await api.mutate({ action: "character-add", kind: "squad", id: "rook", displayName: "Rook", description: "Quiet." });
    const afterSq = readRaw(wt, "data/squad.json");
    assert.ok(afterSq.includes('"size": 0.0'));
    assert.deepEqual(lineDiffCount(squadText, afterSq), { added: 2, removed: 1 });
    await api.mutate({ action: "undo", commit: rSqAdd.committed });
    assert.equal(readRaw(wt, "data/squad.json"), squadText);

    // 7. location-roster-fix (enemy_pool.add + boss.enemy_id)
    const locSha = git(wt, "rev-parse", "HEAD");
    const rPool = await api.mutate({ action: "location-roster-fix", location: "pier", field: "enemy_pool.add", value: "raider", expectedSha: locSha });
    const afterPool = readRaw(wt, "data/locations.json");
    assert.deepEqual(changedLineNumbers(locText, afterPool), [2]);
    assert.ok(afterPool.includes('"default_raid_seconds": 600.0'));
    assert.ok(afterPool.includes('"weight": 1.0}'));
    assert.equal(afterPool.endsWith("\n"), false, "missing final newline preserved on locations");
    await api.mutate({ action: "undo", commit: rPool.committed });
    assert.equal(readRaw(wt, "data/locations.json"), locText);

    const locSha2 = git(wt, "rev-parse", "HEAD");
    const rBoss = await api.mutate({ action: "location-roster-fix", location: "quay", field: "boss.enemy_id", value: "raider", expectedSha: locSha2, expectedValue: "rat" });
    const afterBoss = readRaw(wt, "data/locations.json");
    assert.deepEqual(changedLineNumbers(locText, afterBoss), [3]);
    assert.ok(afterBoss.includes('"hp": 100.0'));
    await api.mutate({ action: "undo", commit: rBoss.committed });
    assert.equal(readRaw(wt, "data/locations.json"), locText);
  } finally {
    fake.cleanup();
    fs.rmSync(wtRoot, { recursive: true, force: true });
  }
});

test("A2: remove refuses steps/lines still referenced by requires-quest or unlocks; A3: undo handles deleted file and symlink safely", async () => {
  const fake = makeFakeRepo();
  const wtRoot = tmpRoot("vs-refs-wt-");
  try {
    fs.writeFileSync(path.join(fake.origin, "data/questlines.json"), JSON.stringify({
      questlines: {
        popper: {
          steps: [
            { id: "step_a", title: "Step A", story: "Start.", rep: 0.1 },
            { id: "step_b", title: "Step B", story: "Next.", requires: { quests: ["step_a"] }, rep: 0.1 },
            { id: "step_c", title: "Step C", story: "End.", outcomes: [{ id: "win", unlocks: ["step_b"] }], rep: 0.1 },
          ],
        },
      },
    }, null, 2) + "\n", "utf8");
    fs.writeFileSync(path.join(fake.origin, "data/trader_relations.json"), JSON.stringify({
      traders: {
        popper: {
          rivals: [],
          lines: {
            intro: "Hello.",
            followup: { text: "Again.", requires_line: "popper.intro" },
          },
        },
      },
    }, null, 2) + "\n", "utf8");
    fs.writeFileSync(path.join(fake.origin, "README.md"), "notes\n", "utf8");
    git(fake.origin, "add", "data", "README.md");
    git(fake.origin, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "refs fixture");
    git(fake.clone, "fetch", "-q", "origin");
    git(fake.clone, "merge", "--ff-only", "-q", "origin/main");

    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });

    await assert.rejects(
      api.mutate({ action: "quest-step-remove", trader: "popper", id: "step_a" }),
      (e) => e.status === 409 && /"Step B" \(step_b\)/.test(e.message) && /still point to it/i.test(e.message),
    );
    await assert.rejects(
      api.mutate({ action: "quest-step-remove", trader: "popper", id: "step_b" }),
      (e) => e.status === 409 && /"Step C" \(step_c\)/.test(e.message) && /still point to it/i.test(e.message),
    );
    await assert.rejects(
      api.mutate({ action: "line-remove", speaker: "popper", key: "intro" }),
      (e) => e.status === 409 && /popper\.followup/.test(e.message) && /still point to it/i.test(e.message),
    );

    // Reorder step_b above step_a warns about explicit reference.
    const rMove = await api.mutate({ action: "quest-step-reorder", trader: "popper", id: "step_b", direction: "up" });
    assert.match(rMove.result.dependencyNote, /explicitly references "Step A" \(step_a\)/);
    const wt = wtPathFor(wtRoot)(fake.clone, rMove.branch);

    // A3: unrelated deleted tracked file must NOT cause a 500 ENOENT in undoAuthorIn.
    fs.rmSync(path.join(wt, "README.md"));
    const rUndo = await api.mutate({ action: "undo", commit: rMove.committed });
    assert.equal(rUndo.action, "undo");

    // A3: touched deleted file gives a plain 404/409 refusal (not 500).
    const rAdd = await api.mutate({ action: "quest-step-add", trader: "popper", id: "step_d", title: "Step D", story: "Later." });
    fs.rmSync(path.join(wt, "data/questlines.json"));
    await assert.rejects(
      api.mutate({ action: "undo", commit: rAdd.committed }),
      (e) => (e.status === 404 || e.status === 409) && /missing data file/i.test(e.message),
    );
  } finally {
    fake.cleanup();
    fs.rmSync(wtRoot, { recursive: true, force: true });
  }
});

test("A1: randomized span edits match plain object edits across styles", () => {
  let seed = 0x5eed1234;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];

  for (let trial = 0; trial < 40; trial++) {
    const eol = pick(["\n", "\r\n"]);
    const indent = pick(["  ", "    ", "\t"]);
    const tight = rand() < 0.5;
    const finalNl = rand() < 0.5 ? eol : "";
    const openObj = tight ? "{" : "{ ";
    const closeObj = tight ? "}" : " }";
    const colon = rand() < 0.7 ? ": " : ":";
    const comma = rand() < 0.7 ? ", " : ",";

    const items = [0, 1, 2].map((i) => ({ id: `s_${i}`, val: i + 1, label: `Item ${i}` }));
    const itemLines = items.map((it) => `${indent}${indent}${openObj}"id"${colon}"${it.id}"${comma}"val"${colon}${it.val}.0${comma}"label"${colon}"${it.label}"${closeObj}`);
    let text = [
      "{",
      `${indent}"items"${colon}[`,
      itemLines.join(`,${eol}`),
      `${indent}]${comma.trimEnd() ? "," : ","}`,
      `${indent}"map"${colon}${openObj}"k0"${colon}"caf\\u00e9"${comma}"k1"${colon}2.0${closeObj}`,
      "}",
    ].join(eol) + finalNl;
    let doc = JSON.parse(text);

    for (let step = 0; step < 8; step++) {
      const opType = pick(["set-map", "del-map", "insert-item", "del-item", "swap-item", "update-item"]);
      if (opType === "set-map") {
        const k = `k${Math.floor(rand() * 5)}`;
        const v = rand() < 0.5 ? `v_${step}` : step * 10 + 1;
        doc.map[k] = v;
        text = applyJsonEdits(text, [{ op: "set", path: ["map", k], value: v }], doc);
      } else if (opType === "del-map") {
        const keys = Object.keys(doc.map);
        if (!keys.length) continue;
        const k = pick(keys);
        delete doc.map[k];
        text = applyJsonEdits(text, [{ op: "delete", path: ["map", k] }], doc);
      } else if (opType === "insert-item") {
        const idx = Math.floor(rand() * (doc.items.length + 1));
        const it = { id: `n_${step}`, val: step + 5, label: `New ${step}` };
        doc.items.splice(idx, 0, it);
        text = applyJsonEdits(text, [{ op: "insert", path: ["items"], index: idx, value: it }], doc);
      } else if (opType === "del-item") {
        if (!doc.items.length) continue;
        const idx = Math.floor(rand() * doc.items.length);
        doc.items.splice(idx, 1);
        text = applyJsonEdits(text, [{ op: "delete", path: ["items", idx] }], doc);
      } else if (opType === "swap-item") {
        if (doc.items.length < 2) continue;
        const i = Math.floor(rand() * doc.items.length);
        const j = Math.floor(rand() * doc.items.length);
        if (i === j) continue;
        const tmp = doc.items[i];
        doc.items[i] = doc.items[j];
        doc.items[j] = tmp;
        text = applyJsonEdits(text, [{ op: "swap", path: ["items"], indexA: i, indexB: j }], doc);
      } else if (opType === "update-item") {
        if (!doc.items.length) continue;
        const idx = Math.floor(rand() * doc.items.length);
        const nv = `Updated ${step}`;
        doc.items[idx].label = nv;
        text = applyJsonEdits(text, [{ op: "set", path: ["items", idx, "label"], value: nv }], doc);
      }
      assert.deepEqual(JSON.parse(text), doc);
      assert.equal(text.endsWith(eol), finalNl !== "", "final newline preserved across random edits");
    }
  }
});

test("I: json-span handles a 3 MB single-line JSON file without quadratic slowdown", { timeout: 15_000 }, () => {
  const entries = [];
  let bytes = 0;
  for (let i = 0; bytes < 3 * 1024 * 1024; i++) {
    const item = `{"id":"item_${i}","label":"Synthetic entry ${i} for single-line speed verification","val":1.0}`;
    entries.push(item);
    bytes += item.length + 1;
  }
  const raw = `{"items":[${entries.join(",")}]}`;
  assert.ok(raw.length > 3 * 1024 * 1024, `expected > 3 MB, got ${raw.length}`);
  assert.equal(raw.includes("\n"), false);

  const t0 = Date.now();
  const out = applyJsonEdits(raw, [{ op: "set", path: ["items", 0, "label"], value: "Updated entry 0" }]);
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 10_000, `expected < 10s on 3 MB single-line JSON, took ${elapsedMs}ms`);
  assert.ok(out.includes('"label":"Updated entry 0"'));
  assert.ok(out.includes('"val":1.0'));
  assert.equal(out.includes("\n"), false);
});

test("G/H/J/K: remove dependency note, bounded code-ref scan, invalid UTF-8 refusal, and optional ref file safety", async () => {
  const fake = makeFakeRepo();
  const wtRoot = tmpRoot("vs-ghjk-wt-");
  try {
    fs.writeFileSync(path.join(fake.origin, "data/questlines.json"), JSON.stringify({
      questlines: {
        popper: {
          steps: [
            { id: "step_one", title: "Step One", story: "First.", rep: 0.1 },
            { id: "step_two", title: "Step Two", story: "Second.", rep: 0.1 },
            { id: "step_three", title: "Step Three", story: "Third.", rep: 0.1 },
          ],
        },
      },
    }, null, 2) + "\n", "utf8");
    fs.writeFileSync(path.join(fake.origin, "data/trader_relations.json"), JSON.stringify({
      traders: {
        popper: {
          rivals: [],
          lines: { greet: "Hello.", farewell: "Bye." },
        },
      },
    }, null, 2) + "\n", "utf8");
    // Code/test references to step_two (and noise inside skipped dirs).
    fs.mkdirSync(path.join(fake.origin, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(fake.origin, "tests"), { recursive: true });
    fs.mkdirSync(path.join(fake.origin, "addons/thirdparty"), { recursive: true });
    fs.mkdirSync(path.join(fake.origin, ".godot"), { recursive: true });
    fs.writeFileSync(path.join(fake.origin, "scripts/hook.gd"), 'const Q = "step_two"\nvar alt = \'step_two\'\n', "utf8");
    fs.writeFileSync(path.join(fake.origin, "scripts/panel.tscn"), '[node name="step_two"]\n', "utf8");
    fs.writeFileSync(path.join(fake.origin, "tests/test_q.py"), 'assert "popper.greet" in lines\n', "utf8");
    fs.writeFileSync(path.join(fake.origin, "scripts/notes.txt"), '"step_two"\n', "utf8"); // ignored extension
    fs.writeFileSync(path.join(fake.origin, "addons/thirdparty/x.gd"), '"step_two"\n', "utf8"); // skipped dir
    fs.writeFileSync(path.join(fake.origin, ".godot/cache.json"), '"step_two"\n', "utf8"); // skipped dir
    git(fake.origin, "add", ".");
    git(fake.origin, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "ghjk fixture");
    git(fake.clone, "fetch", "-q", "origin");
    git(fake.clone, "merge", "--ff-only", "-q", "origin/main");

    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });

    // G + H: removing non-last step_two gives dependencyNote AND codeRefWarning (3 hits across hook.gd + panel.tscn; plain file names only; ignores .txt, addons, .godot, self).
    const rRem = await api.mutate({ action: "quest-step-remove", trader: "popper", id: "step_two" });
    assert.match(rRem.result.dependencyNote, /"Step Three" \(step_three\) now comes after "Step One" \(step_one\) instead of "Step Two" \(step_two\)\./);
    assert.equal(rRem.result.codeRefHits, 3);
    assert.equal(rRem.result.codeRefIncomplete, false);
    assert.match(rRem.result.codeRefWarning, /3 other places in game files: hook\.gd, panel\.tscn\./);
    assert.doesNotMatch(rRem.result.codeRefWarning, /scripts\//);
    assert.deepEqual(rRem.result.codeRefFiles, ["scripts/hook.gd", "scripts/panel.tscn"]);
    const wt = wtPathFor(wtRoot)(fake.clone, rRem.branch);

    // Undo and confirm removing the LAST step omits dependencyNote.
    await api.mutate({ action: "undo", commit: rRem.committed });
    const rLast = await api.mutate({ action: "quest-step-remove", trader: "popper", id: "step_three" });
    assert.equal(rLast.result.dependencyNote, undefined);
    await api.mutate({ action: "undo", commit: rLast.committed });

    // H: relation line removal finds exact "popper.greet" in tests/test_q.py (not "possibly used").
    const rLine = await api.mutate({ action: "line-remove", speaker: "popper", key: "greet" });
    assert.equal(rLine.result.codeRefHits, 1);
    assert.equal(rLine.result.codeRefPossible, undefined);
    assert.match(rLine.result.codeRefWarning, /1 other place in game files: test_q\.py\./);
    await api.mutate({ action: "undo", commit: rLine.committed });

    // H: bare quoted line key "farewell" (no "popper.farewell") reports as "possibly used".
    fs.writeFileSync(path.join(wt, "scripts/dialog.gd"), 'show_line("farewell")\n', "utf8");
    const rMaybeLine = await api.mutate({ action: "line-remove", speaker: "popper", key: "farewell" });
    assert.equal(rMaybeLine.result.codeRefHits, 1);
    assert.equal(rMaybeLine.result.codeRefPossible, true);
    assert.match(rMaybeLine.result.codeRefWarning, /possibly used in 1 other place in game files: dialog\.gd\./);
    await api.mutate({ action: "undo", commit: rMaybeLine.committed });
    fs.rmSync(path.join(wt, "scripts/dialog.gd"));

    // H: symlink is never followed; bound hit sets incomplete + "couldn't check everything".
    const outsideFile = path.join(wtRoot, "outside.gd");
    fs.writeFileSync(outsideFile, '"step_two"\n', "utf8");
    fs.symlinkSync(outsideFile, path.join(wt, "scripts/link.gd"));
    const scanOk = await scanCodeReferences(wt, "step_two", { excludeRel: "data/questlines.json" });
    assert.equal(scanOk.hits, 3, "symlink outside worktree must be ignored");
    const boundedApi = authorFor(fake.clone, {
      now: NOW,
      managedPath: wtPathFor(wtRoot),
      allowedGitRoots: [fake.root],
      codeScan: { maxFiles: 1 },
    });
    const rBound = await boundedApi.mutate({ action: "quest-step-remove", trader: "popper", id: "step_two" });
    assert.equal(rBound.result.codeRefIncomplete, true);
    assert.match(rBound.result.codeRefWarning, /couldn't check everything/i);
    await api.mutate({ action: "undo", commit: rBound.committed });
    fs.rmSync(path.join(wt, "scripts/link.gd"));

    // K: missing optional data/contracts.json is fine (already tested above); invalid JSON refuses removal.
    const contractsPath = path.join(wt, "data/contracts.json");
    fs.writeFileSync(contractsPath, "{not valid json", "utf8");
    const qlBeforeBad = fs.readFileSync(path.join(wt, "data/questlines.json"));
    await assert.rejects(
      api.mutate({ action: "quest-step-remove", trader: "popper", id: "step_two" }),
      (e) => e.status === 409 && /contracts\.json/.test(e.message) && /not valid JSON/i.test(e.message),
    );
    assert.deepEqual(fs.readFileSync(path.join(wt, "data/questlines.json")), qlBeforeBad, "nothing written on invalid optional file");

    // K: symlinked optional data/contracts.json refuses removal (even pointing outside).
    fs.rmSync(contractsPath);
    const outsideContracts = path.join(wtRoot, "outside-contracts.json");
    fs.writeFileSync(outsideContracts, JSON.stringify({ contracts: [] }), "utf8");
    fs.symlinkSync(outsideContracts, contractsPath);
    await assert.rejects(
      api.mutate({ action: "quest-step-remove", trader: "popper", id: "step_two" }),
      (e) => e.status === 403 && /contracts\.json/.test(e.message) && /symlink/i.test(e.message),
    );
    assert.deepEqual(fs.readFileSync(path.join(wt, "data/questlines.json")), qlBeforeBad, "nothing written on symlinked optional file");
    fs.rmSync(contractsPath);

    // J: invalid UTF-8 bytes in target file refuse in plain words and leave bytes untouched.
    const badBytes = Buffer.concat([Buffer.from('{"questlines":{"popper":{"steps":[{"id":"x","title":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}]}}}')]);
    const qlPath = path.join(wt, "data/questlines.json");
    const origQlBytes = fs.readFileSync(qlPath);
    fs.writeFileSync(qlPath, badBytes);
    git(wt, "add", "data/questlines.json");
    git(wt, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "bad utf8");
    await assert.rejects(
      api.mutate({ action: "quest-step-remove", trader: "popper", id: "x" }),
      (e) => e.status === 409 && /not valid UTF-8/i.test(e.message),
    );
    assert.deepEqual(fs.readFileSync(qlPath), badBytes, "invalid UTF-8 file left untouched");
    fs.writeFileSync(qlPath, origQlBytes);
  } finally {
    fake.cleanup();
    fs.rmSync(wtRoot, { recursive: true, force: true });
  }
});

test("scanCodeReferences finishes complete on 700 files + 3 MB script, names 2 files + N more, and stays safe on symlinks/FIFOs", async () => {
  const root = tmpRoot("vs-scan-scale-");
  const proj = path.join(root, "proj");
  const outside = path.join(root, "outside");
  try {
    fs.mkdirSync(path.join(proj, "scripts"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "leak.gd"), 'const X = "target_tok"\n', "utf8");
    fs.symlinkSync(outside, path.join(proj, "escape_dir"));

    // 700 small files (total ~14 MB with padding? keep small files fast + one 3 MB script).
    const smallBody = "// " + "a".repeat(16 * 1024) + "\n"; // ~16 KB * 700 = ~11.2 MB
    for (let i = 0; i < 700; i++) {
      const prefix = i === 10 || i === 25 || i === 40 || i === 55 ? 'const R = "target_tok"\n' : "";
      fs.writeFileSync(path.join(proj, "scripts", `s_${String(i).padStart(3, "0")}.gd`), prefix + smallBody, "utf8");
    }
    // One 3 MB script with a match at the very end.
    const bigPad = "// " + "b".repeat(1023) + "\n";
    const bigChunks = Array.from({ length: 3 * 1024 }, () => bigPad);
    bigChunks.push('const BIG = "target_tok"\n');
    fs.writeFileSync(path.join(proj, "scripts", "huge_script.gd"), bigChunks.join(""), "utf8");

    let scan;
    scan = await scanCodeReferences(proj, "target_tok", { yieldSliceMs: 5 });
    assert.equal(scan.incomplete, false, "700 files + 3 MB script must finish complete");
    assert.equal(scan.hits, 5, "must find 4 small hits + 1 hit at end of 3 MB script, ignoring escape_dir");
    assert.equal(scan.fileCount, 5);
    assert.deepEqual(scan.files.slice(0, 2), ["scripts/huge_script.gd", "scripts/s_010.gd"]);

    // Real event-loop yield test: deterministically advance the scan clock past yieldSliceMs
    // and verify queued setImmediate callbacks actually interleave before the scan resolves.
    let immTicks = 0;
    let scanning = true;
    const pump = () => {
      if (!scanning) return;
      immTicks++;
      setImmediate(pump);
    };
    setImmediate(pump);
    let fakeMs = 0;
    const fakeNow = () => { fakeMs += 6; return fakeMs; };
    let yieldScan;
    try {
      yieldScan = await scanCodeReferences(proj, "target_tok", { yieldSliceMs: 15, maxMs: 100_000, now: fakeNow });
    } finally {
      scanning = false;
    }
    assert.equal(yieldScan.incomplete, false, "yielding scan must still finish complete");
    assert.equal(yieldScan.hits, 5);
    assert.ok(immTicks >= 10, `expected event loop to run setImmediate callbacks during scan, got ${immTicks}`);

    // codeRefWarning via authorFor names up to 2 plain file names and "and N more".
    const fake = makeFakeRepo("scan-warn");
    const wtRoot = tmpRoot("vs-scan-warn-wt-");
    try {
      fs.mkdirSync(path.join(fake.origin, "data"), { recursive: true });
      fs.writeFileSync(path.join(fake.origin, "data/questlines.json"), JSON.stringify({
        questlines: { popper: { steps: [{ id: "step_z", title: "Step Z", story: "", rep: 1 }] } },
      }, null, 2) + "\n", "utf8");
      for (const rel of ["a/first.gd", "b/second.gd", "c/third.gd", "d/fourth.gd"]) {
        const full = path.join(fake.origin, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, 'const Q = "step_z"\n', "utf8");
      }
      git(fake.origin, "add", ".");
      git(fake.origin, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "warn fixture");
      git(fake.clone, "fetch", "-q", "origin");
      git(fake.clone, "merge", "--ff-only", "-q", "origin/main");

      const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
      const res = await api.mutate({ action: "quest-step-remove", trader: "popper", id: "step_z" });
      assert.equal(res.result.codeRefWarning, "Heads up: also mentioned in 4 other places in game files: fourth.gd, third.gd and 2 more.");
      assert.equal(res.result.codeRefIncomplete, false);
    } finally {
      fake.cleanup();
      fs.rmSync(wtRoot, { recursive: true, force: true });
    }

    // Optional POSIX FIFO check: must not hang thanks to O_NONBLOCK + fstat isFile().
    if (process.platform !== "win32") {
      const fifoDir = path.join(root, "fifo_proj");
      fs.mkdirSync(fifoDir, { recursive: true });
      const fifoPath = path.join(fifoDir, "trap.gd");
      let fifoCreated = false;
      try {
        execFileSync("mkfifo", [fifoPath]);
        fifoCreated = true;
      } catch {
        // mkfifo unavailable in environment; skip only that sub-check.
      }
      if (fifoCreated) {
        const fifoScan = await scanCodeReferences(fifoDir, "target_tok", { maxMs: 500 });
        assert.equal(fifoScan.hits, 0);
        assert.equal(fifoScan.incomplete, false, "FIFO skipped cleanly by lstat isFile()");
      }
    }

    // Confirm raw git error wording is gone from author.mjs and marks.mjs.
    const authorSrc = fs.readFileSync(new URL("../server/storybook/author.mjs", import.meta.url), "utf8");
    const marksSrc = fs.readFileSync(new URL("../server/storybook/marks.mjs", import.meta.url), "utf8");
    assert.doesNotMatch(authorSrc, /Nothing changed to commit\./);
    assert.doesNotMatch(marksSrc, /Nothing changed to commit\./);
    assert.match(authorSrc, /Nothing to change\./);
    assert.match(marksSrc, /Nothing to change\. Your saved marks are kept\./);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("scanCodeReferences marks incomplete and skips reading if folder/file is swapped mid-search", async () => {
  const root = tmpRoot("vs-scan-swap-");
  const proj = path.join(root, "proj");
  const outside = path.join(root, "outside");
  const origOpenSync = fs.openSync;
  try {
    fs.mkdirSync(path.join(proj, "scripts"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(proj, "scripts", "a.gd"), "// clean\n", "utf8");
    fs.writeFileSync(path.join(outside, "a.gd"), 'const LEAK = "swap_tok"\n', "utf8");
    fs.writeFileSync(path.join(proj, "scripts", "b.gd"), 'const OK = "swap_tok"\n', "utf8");

    // 1. Parent dir swapped to a symlink pointing outside between lstat and openSync.
    let swapped = false;
    const scriptsDir = path.join(proj, "scripts");
    const scriptsBackup = path.join(root, "scripts_backup");
    fs.openSync = function patchedOpen(target, flags, mode) {
      if (!swapped && String(target) === path.join(scriptsDir, "a.gd")) {
        swapped = true;
        fs.renameSync(scriptsDir, scriptsBackup);
        fs.symlinkSync(outside, scriptsDir);
      }
      return origOpenSync.call(fs, target, flags, mode);
    };
    const swapRes = await scanCodeReferences(proj, "swap_tok");
    fs.openSync = origOpenSync;
    assert.equal(swapped, true, "swap hook fired");
    assert.equal(swapRes.incomplete, true, "parent-dir swap must mark scan incomplete");
    assert.equal(swapRes.hits, 0, "must never count hits from outside swapped folder");
    assert.deepEqual(swapRes.files, []);
    fs.rmSync(scriptsDir);
    fs.renameSync(scriptsBackup, scriptsDir);

    // 2. Swap-and-swap-back between lstat and post-open check (even when realpath matches abs again).
    let bounceSwapped = false;
    fs.openSync = function patchedOpenBounce(target, flags, mode) {
      if (!bounceSwapped && String(target) === path.join(scriptsDir, "a.gd")) {
        bounceSwapped = true;
        fs.renameSync(scriptsDir, scriptsBackup);
        fs.symlinkSync(outside, scriptsDir);
        const fd = origOpenSync.call(fs, target, flags, mode);
        fs.rmSync(scriptsDir);
        fs.renameSync(scriptsBackup, scriptsDir);
        return fd;
      }
      return origOpenSync.call(fs, target, flags, mode);
    };
    const bounceRes = await scanCodeReferences(proj, "swap_tok");
    fs.openSync = origOpenSync;
    assert.equal(bounceSwapped, true, "bounce swap hook fired");
    assert.equal(bounceRes.incomplete, true, "swap-and-swap-back must mark scan incomplete");
    assert.equal(bounceRes.hits, 0, "must never read fd opened from outside before swap-back");

    // 3. Review copy root folder itself replaced mid-search (different dev/ino at same path).
    let rootSwapped = false;
    const projBackup = path.join(root, "proj_backup");
    fs.openSync = function patchedOpenRoot(target, flags, mode) {
      if (!rootSwapped && String(target) === path.join(scriptsDir, "a.gd")) {
        rootSwapped = true;
        fs.renameSync(proj, projBackup);
        fs.mkdirSync(path.join(proj, "scripts"), { recursive: true });
        fs.writeFileSync(path.join(proj, "scripts", "a.gd"), 'const LEAK = "swap_tok"\n', "utf8");
      }
      return origOpenSync.call(fs, target, flags, mode);
    };
    const rootRes = await scanCodeReferences(proj, "swap_tok");
    fs.openSync = origOpenSync;
    assert.equal(rootSwapped, true, "root swap hook fired");
    assert.equal(rootRes.incomplete, true, "replaced root folder must mark scan incomplete");
    assert.equal(rootRes.hits, 0, "must bail out without counting hits after root swap");
    fs.rmSync(proj, { recursive: true, force: true });
    fs.renameSync(projBackup, proj);

    // 4. Single file atomically replaced (different inode) between lstat and openSync.
    let fileReplaced = false;
    const targetFile = path.join(scriptsDir, "a.gd");
    const replacement = path.join(scriptsDir, "a.tmp");
    fs.openSync = function patchedOpenFile(target, flags, mode) {
      if (!fileReplaced && String(target) === targetFile) {
        fileReplaced = true;
        fs.writeFileSync(replacement, 'const REPLACED = "swap_tok"\n', "utf8");
        fs.renameSync(replacement, targetFile);
      }
      return origOpenSync.call(fs, target, flags, mode);
    };
    const replaceRes = await scanCodeReferences(proj, "swap_tok");
    fs.openSync = origOpenSync;
    assert.equal(fileReplaced, true, "file replacement hook fired");
    assert.equal(replaceRes.incomplete, true, "file inode mismatch must mark scan incomplete");
    assert.deepEqual(replaceRes.files, ["scripts/b.gd"], "skipped replaced file while remaining safe file was still scanned");
  } finally {
    fs.openSync = origOpenSync;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("json-span rename-key and swap-keys preserve untouched bytes, floats, escapes, CRLF, and reject bad ops", () => {
  const raw = [
    "{",
    '\t"keep": 1.0,',
    '\t"items": {',
    '\t\t"alpha": "caf\\u00e9",',
    '\t\t"beta": 2.0,',
    '\t\t"gamma": { "n": 3.0 }',
    "\t}",
    "}",
  ].join("\r\n");

  const expectedRenamed = JSON.parse(raw);
  expectedRenamed.items = { alpha: expectedRenamed.items.alpha, beta_two: 2.0, gamma: expectedRenamed.items.gamma };
  const renamed = applyJsonEdits(raw, [{ op: "rename-key", path: ["items"], fromKey: "beta", toKey: "beta_two" }], expectedRenamed);
  assert.ok(renamed.includes('\t"keep": 1.0,\r\n'));
  assert.ok(renamed.includes('\t\t"alpha": "caf\\u00e9",\r\n'));
  assert.ok(renamed.includes('\t\t"beta_two": 2.0,\r\n'));
  assert.ok(renamed.includes('\t\t"gamma": { "n": 3.0 }'));
  assert.deepEqual(Object.keys(JSON.parse(renamed).items), ["alpha", "beta_two", "gamma"]);
  assert.deepEqual(changedLineNumbers(raw, renamed), [5]);
  assert.equal(renamed.endsWith("\n"), false);

  const expectedSwapped = JSON.parse(raw);
  expectedSwapped.items = { beta: 2.0, alpha: expectedSwapped.items.alpha, gamma: expectedSwapped.items.gamma };
  const swapped = applyJsonEdits(raw, [{ op: "swap-keys", path: ["items"], keyA: "alpha", keyB: "beta" }], expectedSwapped);
  assert.ok(swapped.includes('\t"keep": 1.0,\r\n'));
  assert.ok(swapped.includes('\t\t"beta": 2.0,\r\n\t\t"alpha": "caf\\u00e9",\r\n'));
  assert.ok(swapped.includes('\t\t"gamma": { "n": 3.0 }'));
  assert.deepEqual(Object.keys(JSON.parse(swapped).items), ["beta", "alpha", "gamma"]);

  // deepEqualJson checks object own-key order so a mismatched swap-keys order is rejected.
  const wrongOrder = JSON.parse(raw);
  assert.throws(
    () => applyJsonEdits(raw, [{ op: "swap-keys", path: ["items"], keyA: "alpha", keyB: "beta" }], wrongOrder),
    (e) => e instanceof JsonSpanError && /did not match/i.test(e.message),
  );

  // Reject duplicate target, missing key, forbidden key, and non-object target.
  assert.throws(
    () => applyJsonEdits(raw, [{ op: "rename-key", path: ["items"], fromKey: "alpha", toKey: "beta" }]),
    (e) => e instanceof JsonSpanError && e.status === 409,
  );
  assert.throws(
    () => applyJsonEdits(raw, [{ op: "rename-key", path: ["items"], fromKey: "missing", toKey: "x" }]),
    (e) => e instanceof JsonSpanError,
  );
  assert.throws(
    () => applyJsonEdits(raw, [{ op: "rename-key", path: ["items"], fromKey: "alpha", toKey: "__proto__" }]),
    (e) => e instanceof JsonSpanError && e.status === 400,
  );
  assert.throws(
    () => applyJsonEdits(raw, [{ op: "swap-keys", path: ["items"], keyA: "alpha", keyB: "missing" }]),
    (e) => e instanceof JsonSpanError,
  );
  assert.throws(
    () => applyJsonEdits('{"arr":[1,2]}', [{ op: "swap-keys", path: ["arr"], keyA: "0", keyB: "1" }]),
    (e) => e instanceof JsonSpanError,
  );
});
