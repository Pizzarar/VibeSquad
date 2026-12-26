// Audit item 7b: damaged or unreadable inbox.json must never read as empty or be overwritten.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { addInboxCards, addInboxCardsAsync, readInboxCards, writeInboxCards } from "../server/inbox.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { clearAllConfigWarnings, getConfigWarnings, MAX_CORRUPT_BACKUPS } from "../server/user-settings.mjs";

const CLI = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("..", import.meta.url));

function tmpHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vs-inbox-damaged-"));
  t.after(() => {
    clearAllConfigWarnings();
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

const backups = (home) => fs.readdirSync(home).filter((n) => n.startsWith("inbox.json.corrupt-"));

test("missing inbox.json still reads as empty and allows add", (t) => {
  const home = tmpHome(t);
  assert.deepEqual(readInboxCards(home), []);
  const res = addInboxCards({ ideas: ["first card"], baseHome: home, teamId: "vibesquad", laneId: "bug-chaser" }, ROOT);
  assert.equal(res.added.length, 1);
  assert.equal(readInboxCards(home).length, 1);
});

test("corrupt inbox.json throws on read/write, preserves bytes, saves one backup, and fails vs inbox list", async (t) => {
  const home = tmpHome(t);
  const file = path.join(home, "inbox.json");
  fs.writeFileSync(file, "{damaged", "utf8");

  assert.throws(() => readInboxCards(home), /inbox\.json cannot be read or parsed/);
  assert.throws(
    () => addInboxCards({ ideas: ["new"], baseHome: home, teamId: "vibesquad", laneId: "bug-chaser" }, ROOT),
    /refusing to overwrite/,
  );
  await assert.rejects(
    () => addInboxCardsAsync({ ideas: ["new"], baseHome: home, teamId: "vibesquad", laneId: "bug-chaser" }, ROOT),
    /refusing to overwrite/,
  );
  assert.throws(() => writeInboxCards([], home), /refusing to overwrite/);
  assert.equal(fs.readFileSync(file, "utf8"), "{damaged");

  assert.equal(backups(home).length, 1);
  assert.equal(fs.readFileSync(path.join(home, backups(home)[0]), "utf8"), "{damaged");
  assert.ok(getConfigWarnings().some((w) => w.label === "inbox.json"));

  const cli = spawnSync(process.execPath, [CLI, "inbox", "list"], {
    encoding: "utf8",
    env: { ...process.env, VIBESQUAD_HOME: home },
  });
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr, /inbox\.json cannot be read or parsed/);
  assert.doesNotMatch(cli.stdout, /0 ideas in Inbox/);
  assert.equal(backups(home).length, 1, "repeated reads must not duplicate backup copies");
});

test("wrong-shape JSON inbox.json throws on read and refuses overwrite on every write helper", async (t) => {
  const home = tmpHome(t);
  const file = path.join(home, "inbox.json");
  const bad = JSON.stringify({ cards: "not-an-array" });
  fs.writeFileSync(file, bad, "utf8");

  assert.throws(() => readInboxCards(home), /inbox\.json cannot be read or parsed/);
  assert.throws(
    () => addInboxCards({ ideas: ["new"], baseHome: home, teamId: "vibesquad", laneId: "bug-chaser" }, ROOT),
    /refusing to overwrite/,
  );
  await assert.rejects(
    () => addInboxCardsAsync({ ideas: ["new"], baseHome: home, teamId: "vibesquad", laneId: "bug-chaser" }, ROOT),
    /refusing to overwrite/,
  );
  assert.throws(() => writeInboxCards([], home), /refusing to overwrite/);
  assert.equal(fs.readFileSync(file, "utf8"), bad);
  assert.equal(backups(home).length, 1);
});

test("unreadable inbox.json directory returns error instead of empty list", (t) => {
  const home = tmpHome(t);
  fs.mkdirSync(path.join(home, "inbox.json"));
  assert.throws(() => readInboxCards(home), /inbox\.json cannot be read or parsed/);
});

test("GET /__vibesquad/inbox returns 500 with plain error when inbox.json is damaged", async (t) => {
  const home = tmpHome(t);
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
  });

  const file = path.join(home, "inbox.json");
  fs.writeFileSync(file, "{broken", "utf8");

  const handler = createVibesquadMiddleware(ROOT, { homeDir: home });
  const srv = http.createServer((req, res) => {
    handler(req, res, () => {
      res.statusCode = 404;
      res.end("not found");
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  const { port } = srv.address();

  const res = await fetch(`http://127.0.0.1:${port}/__vibesquad/inbox`);
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.match(body.error, /inbox\.json cannot be read or parsed/);
  assert.equal(body.cards, undefined);
  assert.equal(fs.readFileSync(file, "utf8"), "{broken");
});

test("corrupt backups are capped at MAX_CORRUPT_BACKUPS while preserving the first (oldest) copy", (t) => {
  const home = tmpHome(t);
  const file = path.join(home, "inbox.json");
  const total = MAX_CORRUPT_BACKUPS + 4;
  let firstBackup = null;
  const savedContents = [];

  for (let i = 0; i < total; i++) {
    const content = `{damaged-${i}`;
    savedContents.push(content);
    fs.writeFileSync(file, content, "utf8");
    const before = new Set(backups(home));
    assert.throws(() => readInboxCards(home), /inbox\.json cannot be read or parsed/);
    const after = backups(home);
    const created = after.find((n) => !before.has(n));
    assert.ok(created, `expected backup for iteration ${i}`);
    if (i === 0) firstBackup = created;
    const tSec = 1_700_000_000 + i * 10;
    fs.utimesSync(path.join(home, created), tSec, tSec);
  }

  const kept = backups(home);
  assert.equal(kept.length, MAX_CORRUPT_BACKUPS, `backups must be capped at ${MAX_CORRUPT_BACKUPS}`);
  assert.ok(kept.includes(firstBackup), "first (oldest) backup must never be deleted");
  assert.equal(fs.readFileSync(path.join(home, firstBackup), "utf8"), savedContents[0]);

  const keptBodies = new Set(kept.map((n) => fs.readFileSync(path.join(home, n), "utf8")));
  for (let i = total - (MAX_CORRUPT_BACKUPS - 1); i < total; i++) {
    assert.ok(keptBodies.has(savedContents[i]), `newest backup ${i} must be retained`);
  }
  assert.ok(!keptBodies.has(savedContents[1]), "middle old backup should be pruned");
});
