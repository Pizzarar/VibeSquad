// `vs inbox list`: default shows open cards (parked + accepted); --status all is allowed; bad statuses still error.
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));

function card(id, status) {
  const now = new Date().toISOString();
  return { id, text: id, title: id, teamId: "vibesquad", laneId: "bug-chaser", scope: "infra", status, createdAt: now, updatedAt: now };
}

function setup(t) {
  const home = mkdtempSync(path.join(tmpdir(), "vs-inbox-list-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cards = [card("idea-1", "parked"), card("idea-2", "accepted"), card("idea-3", "rejected"), card("idea-4", "archived")];
  writeFileSync(path.join(home, "inbox.json"), JSON.stringify({ cards }));
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, VIBESQUAD_HOME: home },
  });
  const list = (...args) => {
    const r = run("inbox", "list", "--json", ...args);
    return { rc: r.status, ids: r.status === 0 ? JSON.parse(r.stdout).map((c) => c.id) : [], err: r.stderr };
  };
  return { list, run };
}

test("vs inbox list: default is open cards (parked + accepted)", (t) => {
  const r = setup(t).list();
  assert.equal(r.rc, 0);
  assert.deepEqual(r.ids, ["idea-1", "idea-2"]);
});

test("vs inbox list --status all returns every card instead of throwing", (t) => {
  const r = setup(t).list("--status", "all");
  assert.equal(r.rc, 0, r.err);
  assert.deepEqual(r.ids, ["idea-1", "idea-2", "idea-3", "idea-4"]);
});

test("vs inbox list --status rejected / bogus", (t) => {
  const { list } = setup(t);
  assert.deepEqual(list("--status", "rejected").ids, ["idea-3"]);
  const bad = list("--status", "bogus");
  assert.notEqual(bad.rc, 0);
  assert.match(bad.err, /must be one of/);
});

test("vs inbox add and list distinguish untriaged cards from holds", (t) => {
  const { run } = setup(t);
  const added = run("inbox", "add", "--lane", "bug-chaser", "--from-brainstorm", "Check inbox copy");
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout, /added 1 untriaged idea/);
  assert.match(added.stdout, /\[idea-5\].*\[untriaged\]/);

  const json = run("inbox", "list", "--json");
  assert.equal(json.status, 0, json.stderr);
  const newCard = JSON.parse(json.stdout).find(({ id }) => id === "idea-5");
  assert.equal(newCard.status, "parked");
  assert.equal(newCard.parkedAt, undefined);
  assert.equal(newCard.held, false);

  const help = run("--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /untriaged cards eligible for idle kicks/);
  assert.match(help.stdout, /--park sets parkedAt and holds the card out of idle kicks/);
});
