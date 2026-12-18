// B9 (PLAN_ONE_CHAT_W1): `vs inbox add --request-id` returns a request id, a retry with the same id is idempotent,
// and `vs inbox list --request-id` shows the card's current status.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { addInboxCards, readInboxCards } from "../server/inbox.mjs";

const CLI = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));

function setup(t) {
  const home = mkdtempSync(path.join(tmpdir(), "vs-inbox-reqid-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, VIBESQUAD_HOME: home } });
  return { home, run };
}

test("add returns a generated request id and stores it on the card", (t) => {
  const { home } = setup(t);
  const res = addInboxCards({ ideas: ["alpha thing"], baseHome: home });
  assert.match(res.requestId, /^req-[0-9a-f]{12}$/);
  assert.equal(res.replayed, false);
  assert.equal(res.added[0].requestId, res.requestId);
});

test("retry with the same request id is idempotent", (t) => {
  const { home } = setup(t);
  const a = addInboxCards({ ideas: ["one", "two"], requestId: "rq-1", baseHome: home });
  const b = addInboxCards({ ideas: ["one", "two"], requestId: "rq-1", baseHome: home });
  assert.equal(a.added.length, 2);
  assert.equal(b.replayed, true);
  assert.deepEqual(b.added.map((c) => c.id), a.added.map((c) => c.id));
  const stored = readInboxCards(home);
  assert.equal(stored.length, 2);
});

test("bad request id is refused", (t) => {
  const { home } = setup(t);
  assert.throws(() => addInboxCards({ ideas: ["x"], requestId: "bad id!", baseHome: home }), /requestId/);
});

test("CLI: add --request-id, retry no-op, list --request-id shows status", (t) => {
  const { home, run } = setup(t);
  const r1 = run("inbox", "add", "cli idea", "--request-id", "rq-cli");
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /added 1 .*request rq-cli/);
  const r2 = run("inbox", "add", "cli idea", "--request-id", "rq-cli");
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /replayed 1 .*request rq-cli/);
  const f = path.join(home, "inbox.json");
  const doc = { cards: readInboxCards(home) };
  assert.equal(doc.cards.length, 1);
  const st = () => JSON.parse(run("inbox", "list", "--request-id", "rq-cli", "--json").stdout).map((c) => c.status);
  assert.deepEqual(st(), ["parked"]);
  doc.cards[0].status = "accepted";
  writeFileSync(f, JSON.stringify(doc));
  assert.deepEqual(st(), ["accepted"]); // status filter defaults to all when a request id is given
  assert.deepEqual(JSON.parse(run("inbox", "list", "--request-id", "nope", "--json").stdout), []);
});
