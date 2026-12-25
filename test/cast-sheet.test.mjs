// Cast sheet wiring: role -> row mapping and seed -> variant determinism.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { transformSync } from "rolldown/utils";

const root = resolve(import.meta.dirname, "..");
const tmpDir = mkdtempSync(join(tmpdir(), "vs-cast-"));
test.after(() => { try { rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} });
const tmp = join(tmpDir, "cast.mjs");
writeFileSync(tmp, transformSync("cast.ts", readFileSync(join(root, "src", "cast.ts"), "utf8"), { lang: "ts" }).code);
const {
  CAST_ROWS,
  CAST_VARIANTS,
  ROLE_LOOK_PREF_KEY,
  ROLE_LOOK_PREFS_KEY,
  availableRoleLooks,
  castCell,
  castCellForVariant,
  castRoleForLook,
  castRow,
  castVariant,
  getRoleLook,
  parseRoleLooks,
  readRoleLooks,
  roleLookKey,
  serializeRoleLooks,
  withRoleLook,
} = await import(pathToFileURL(tmp).href);

const ORDER = ["lead", "retired-lead", "brainstorm", "implement", "mechanical", "review", "audit", "spec", "art", "unknown"];

test("roles map to sheet rows in sheet order", () => {
  assert.deepEqual(CAST_ROWS, ORDER);
  ORDER.forEach((t, i) => assert.equal(castRow(t), i));
});

test("unrecognised roles use the unknown row", () => {
  for (const t of [undefined, "", "wizard", "Lead"]) assert.equal(castRow(t), 9);
});

test("seed picks a stable variant column", () => {
  for (const id of ["a", "agent-1", "b9f2", "ünï"]) {
    const v = castVariant(id);
    assert.ok(v >= 0 && v < CAST_VARIANTS);
    assert.equal(castVariant(id), v);
  }
  const seen = new Set(Array.from({ length: 64 }, (_, i) => castVariant(`agent-${i}`)));
  assert.equal(seen.size, CAST_VARIANTS);
});

test("explicit variant ordinal wins and wraps", () => {
  assert.equal(castVariant("x", 2), 2);
  assert.equal(castVariant("x", 5), 1);
  assert.equal(castVariant("x", -1), 3);
});

test("cell is the top-left of the 64px cell", () => {
  assert.deepEqual(castCell("x", "review", 3), { x: 192, y: 320 });
});

test("public/cast.png is a 256x640 PNG", () => {
  const b = readFileSync(join(root, "public", "cast.png"));
  assert.equal(b.readUInt32BE(16), 256);
  assert.equal(b.readUInt32BE(20), 640);
  assert.ok(statSync(join(root, "public", "cast.png")).size > 0);
});

test("multi-look and single-look Gallery roles report accurate available looks", () => {
  for (const id of ["lead", "buddy", "worker"]) {
    const looks = availableRoleLooks(id);
    assert.equal(looks.length, CAST_VARIANTS, id);
    assert.equal(looks[0].isDefault, true);
    assert.equal(looks[0].variant, 0);
    assert.equal(looks[2].label, "Look 3");
  }
  for (const id of ["overlord", "riffbot", "bugs", "guest-claude", "guest-other", "unknown"]) {
    assert.deepEqual(availableRoleLooks(id), [{ variant: 0, label: "Default", isDefault: true }], id);
    assert.equal(castRoleForLook(id), null, id);
  }
  assert.equal(roleLookKey("brainstorm"), "buddy");
  assert.equal(roleLookKey("mechanical"), "worker");
  assert.equal(roleLookKey("lead"), "lead");
});

test("role look parsing, update, serialization and storage reading are safe and normalized", () => {
  assert.deepEqual(parseRoleLooks(""), {});
  assert.deepEqual(parseRoleLooks("{bad json"), {});
  assert.deepEqual(parseRoleLooks({ brainstorm: 2, mechanical: 3, lead: 0, overlord: 1, worker: 9, bad: 2 }), {
    buddy: 2,
    worker: 3,
  });
  const updated = withRoleLook({}, "lead", 2);
  assert.deepEqual(updated, { lead: 2 });
  assert.equal(getRoleLook("lead", updated), 2);
  assert.equal(serializeRoleLooks(updated), '{"lead":2}');
  const cleared = withRoleLook(updated, "lead", 0);
  assert.deepEqual(cleared, {});
  assert.equal(serializeRoleLooks(cleared), "");

  const fakeStorage = {
    getItem(k) {
      if (k !== ROLE_LOOK_PREFS_KEY) return null;
      return JSON.stringify({ [ROLE_LOOK_PREF_KEY]: '{"buddy":3,"lead":1}' });
    },
  };
  assert.deepEqual(readRoleLooks(fakeStorage), { buddy: 3, lead: 1 });
  assert.deepEqual(castCellForVariant("lead", 2), { x: 128, y: 0 });
  assert.deepEqual(castCellForVariant("brainstorm", 3), { x: 192, y: 128 });
});

test("boringBusts inline BUST_CAST_ROW matches cast.ts CAST_ROWS", () => {
  const bustsSrc = readFileSync(join(root, "src", "boringBusts.ts"), "utf8");
  const match = bustsSrc.match(/BUST_CAST_ROW[^=]*=\s*\{([^}]+)\}/);
  assert.ok(match, "BUST_CAST_ROW found");
  const expected = { lead: castRow("lead"), buddy: castRow("brainstorm"), worker: castRow("mechanical") };
  for (const [k, row] of Object.entries(expected)) {
    assert.match(match[1], new RegExp(`\\b${k}:\\s*${row}\\b`), `${k} row ${row}`);
  }
});

test("role looks are cached until invalidated by event, storage event, or a new save", () => {
  const origLocalStorage = globalThis.localStorage;
  const origWindow = globalThis.window;
  const origParse = JSON.parse;
  const listeners = new Map();
  const data = new Map();
  let parseCount = 0;

  const mockStorage = {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
  };
  const mockWindow = {
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (event) => {
      for (const fn of listeners.get(event.type) ?? []) fn(event);
      return true;
    },
  };

  JSON.parse = (...args) => {
    parseCount++;
    return origParse(...args);
  };
  globalThis.localStorage = mockStorage;
  globalThis.window = mockWindow;

  try {
    const writeLooks = (looksJson) => {
      mockStorage.setItem(ROLE_LOOK_PREFS_KEY, JSON.stringify({ [ROLE_LOOK_PREF_KEY]: looksJson }));
    };

    // First save and read parses once, then repeated sprite reads reuse the cache.
    writeLooks('{"lead":2}');
    parseCount = 0;
    assert.equal(getRoleLook("lead"), 2);
    const firstParses = parseCount;
    assert.ok(firstParses >= 1);
    for (let i = 0; i < 10; i++) {
      assert.equal(castVariant(`agent-${i}`, undefined, "lead"), 2);
      assert.equal(getRoleLook("lead"), 2);
    }
    assert.equal(parseCount, firstParses, "repeated reads must not re-parse localStorage");

    // Unrelated storage event keeps cache warm.
    mockWindow.dispatchEvent({ type: "storage", key: "some.other.key" });
    assert.equal(getRoleLook("lead"), 2);
    assert.equal(parseCount, firstParses, "unrelated storage event must not invalidate cache");

    // Save + vs:role-looks-changed invalidates cache and reflects the new look.
    writeLooks('{"lead":3}');
    mockWindow.dispatchEvent({ type: "vs:role-looks-changed" });
    assert.equal(getRoleLook("lead"), 3);
    assert.ok(parseCount > firstParses);

    // Save + storage event from another tab invalidates cache.
    const parsesBeforeTab = parseCount;
    writeLooks('{"lead":1}');
    mockWindow.dispatchEvent({ type: "storage", key: ROLE_LOOK_PREFS_KEY });
    assert.equal(getRoleLook("lead"), 1);
    assert.ok(parseCount > parsesBeforeTab);

    // Clear via storage event with key: null resets back to default.
    data.clear();
    mockWindow.dispatchEvent({ type: "storage", key: null });
    assert.equal(getRoleLook("lead"), 0);

    // Direct save without dispatching any event must still never read stale data.
    writeLooks('{"lead":2}');
    assert.equal(getRoleLook("lead"), 2);
    writeLooks('{"lead":3}');
    assert.equal(getRoleLook("lead"), 3);
  } finally {
    JSON.parse = origParse;
    if (origLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = origLocalStorage;
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
  }
});
