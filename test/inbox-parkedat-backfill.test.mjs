import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/inbox-parkedat-backfill.mjs", import.meta.url));
const root = join(homedir(), ".cache", "vs-test-tmp", "bug-3325");
const old = "2026-11-01T00:00:00.000Z";
const cutoff = "2026-12-01T00:00:00.000Z";
const card = (id, fields = {}) => ({ id, status: "parked", laneId: "bug", createdAt: old, ...fields });
const cards = [
  card("idea-1", { updatedAt: "2026-11-05T00:00:00.000Z", text: 'Nested delimiters \"}][' }),
  card("idea-2", { laneId: "desk" }),
  card("idea-3", { createdAt: cutoff }),
  card("idea-4", { createdAt: "2026-12-01T00:00:01.000Z" }),
  card("idea-5", { status: "archived" }),
  card("idea-6", { status: "accepted" }),
  card("idea-7", { parkedAt: old }),
];
const source = '﻿{ "meta": {"cards":[]}, "cards": [\r\n' + cards.map(item => JSON.stringify(item)).join(",\r\n") + '\r\n] }\r\n';

function fixture(t, raw = source) {
  mkdirSync(root, { recursive: true });
  const home = mkdtempSync(join(root, "inbox-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, "inbox.json");
  writeFileSync(file, raw);
  const read = () => readFileSync(file, "utf8");
  const run = (...args) => spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, VIBESQUAD_HOME: home, TMPDIR: root, VS_TEST_TMPDIR: root },
  });
  const ok = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  return { file, read, run, ok };
}

test("dry-run counts old unstamped parks by lane without writing", (t) => {
  const { read, ok } = fixture(t);
  assert.deepEqual(ok("--dry-run", "--cutoff", cutoff), { lanes: { bug: 1, desk: 1 }, total: 2 });
  assert.equal(read(), source);
});

test("apply preserves other card bytes and order, is idempotent, and reverts exactly", (t) => {
  const { read, ok } = fixture(t);
  const { reversalFile, total } = ok("--apply", "--cutoff", cutoff);
  assert.equal(total, 2);
  const applied = read();
  const parsed = JSON.parse(applied.replace(/^﻿/, ""));
  assert.deepEqual(parsed.cards, cards.map((item, index) => index < 2 ? { ...item, parkedAt: old } : item));
  for (const item of cards.slice(2)) assert.ok(applied.includes(JSON.stringify(item)));
  assert.deepEqual(parsed.meta, { cards: [] });
  const reversal = JSON.parse(readFileSync(reversalFile, "utf8"));
  assert.equal(reversal.cutoff, cutoff);
  assert.ok(Date.parse(reversal.ts));
  assert.deepEqual(reversal.cards, cards.slice(0, 2).map(({ id }) => ({ id, parkedAt: old })));
  assert.deepEqual(ok("--apply", "--cutoff", cutoff), { lanes: {}, total: 0 });
  assert.equal(read(), applied);
  assert.deepEqual(ok("--revert", reversalFile), { reverted: 2, skipped: 0 });
  assert.equal(read(), source);
});

test("revert skips a re-triaged card and preserves concurrent changes", (t) => {
  const { file, read, ok } = fixture(t, JSON.stringify(cards));
  const { reversalFile } = ok("--apply", "--cutoff", cutoff);
  const current = JSON.parse(read());
  current[0].parkedAt = cutoff;
  current[0].updatedAt = cutoff;
  current[1].text = "edited since apply";
  writeFileSync(file, JSON.stringify(current, null, 2) + "\n");
  assert.deepEqual(ok("--revert", reversalFile), { reverted: 1, skipped: 1 });
  delete current[1].parkedAt;
  assert.deepEqual(JSON.parse(read()), current);
});

test("missing or invalid cutoffs fail without writing", (t) => {
  const { read, run } = fixture(t);
  for (const args of [[], ["--cutoff", "December 1"], ["--cutoff", "2026-02-30T00:00:00Z"]]) {
    const result = run("--apply", ...args);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /cutoff/);
  }
  assert.equal(read(), source);
});

test("falsy stamps are backfilled and removed without reserializing other fields", (t) => {
  const original = '[{"parkedAt":null, "id":"idea-falsy", "status":"parked", '
    + '"createdAt":"2026-11-01T00:00:00.000Z", "exactNumber":9007199254740993}]';
  const { read, ok } = fixture(t, original);
  const { reversalFile, total } = ok("--apply", "--cutoff", "2026-11-30T19:00:00-05:00");
  assert.equal(total, 1);
  assert.equal(read(), original.replace("null", JSON.stringify(old)));
  assert.deepEqual(ok("--revert", reversalFile), { reverted: 1, skipped: 0 });
  assert.equal(read(), original.replace('"parkedAt":null,', ""));
});

test("apply refuses a corrupt inbox without changing its bytes", (t) => {
  const broken = '["unfinished"';
  const { read, run } = fixture(t, broken);
  assert.equal(run("--apply", "--cutoff", cutoff).status, 1);
  assert.equal(read(), broken);
});
