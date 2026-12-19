import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { commandStory } from "../cli/story.mjs";

const addon = fileURLToPath(new URL("../godot/addons/vs_story/", import.meta.url));

async function checkout(t) {
  const repo = await fs.mkdtemp(path.join(process.env.VS_TEST_TMPDIR || os.tmpdir(), "studio-build-"));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const story = async (...args) => {
    let stdout = "";
    let stderr = "";
    const status = await commandStory([...args, "--json"], { cwd: repo, out: s => { stdout += s; }, err: s => { stderr += s; } });
    return { status, stdout, stderr };
  };
  return { repo, story };
}

test("build emits quests, dialogues, entities and flags deterministically", async t => {
  const { repo, story } = await checkout(t);
  for (const args of [["init"], ["new", "entity", "npc.keeper"], ["new", "dialogue", "dlg.greet"],
    ["new", "quest", "bring_lantern"], ["new", "flag", "pier.ready"]]) {
    assert.equal((await story(...args)).status, 0, args.join(" "));
  }
  const built = await story("build");
  assert.equal(built.status, 0, built.stdout + built.stderr);
  const summary = JSON.parse(built.stdout);
  assert.equal(summary.file, "story.json");
  assert.equal(summary.entities, 1);
  const first = await fs.readFile(path.join(repo, "story.json"), "utf8");
  const data = JSON.parse(first);
  assert.deepEqual(Object.keys(data), ["schemaVersion", "quests", "dialogues", "entities", "flags"]);
  assert.equal(data.schemaVersion, 1);
  assert.equal(data.entities["npc.keeper"].id, "npc.keeper");
  assert.ok(data.quests["quest.bring_lantern"]);
  assert.ok(data.dialogues["dlg.greet"]);
  assert.ok(data.flags["pier.ready"]);
  assert.equal((await story("build")).status, 0);
  assert.equal(await fs.readFile(path.join(repo, "story.json"), "utf8"), first);
  assert.ok(first.endsWith("}\n"));
});

test("build refuses an invalid story and writes nothing", async t => {
  const { repo, story } = await checkout(t);
  await story("init");
  await story("new", "dialogue", "dlg.greet");
  const found = (await fs.readdir(path.join(repo, "studio", "narrative", "dialogue")))[0];
  assert.ok(found, "scaffolded dialogue exists");
  await fs.writeFile(path.join(repo, "studio", "narrative", "dialogue", found), "schemaVersion: 1\nid: dlg.greet\nstart: nope\nnodes: {}\n");
  const result = await story("build");
  assert.equal(result.status, 1, result.stdout);
  assert.ok(JSON.parse(result.stdout).findings.some(f => f.severity === "error"));
  await assert.rejects(fs.stat(path.join(repo, "story.json")), { code: "ENOENT" });
});

test("vs_story addon ships a plugin and an autoload script exposing the lookups", async () => {
  const cfg = await fs.readFile(path.join(addon, "plugin.cfg"), "utf8");
  assert.match(cfg, /script="plugin\.gd"/);
  const plugin = await fs.readFile(path.join(addon, "plugin.gd"), "utf8");
  assert.match(plugin, /add_autoload_singleton\("StoryDB"|AUTOLOAD_NAME/);
  assert.match(plugin, /res:\/\/addons\/vs_story\/story_db\.gd/);
  const db = await fs.readFile(path.join(addon, "story_db.gd"), "utf8");
  for (const fn of ["load_file", "get_quest", "get_dialogue", "get_dialogue_node", "get_entity", "get_flag"]) {
    assert.match(db, new RegExp(`func ${fn}\\(`));
  }
  const load = db.slice(db.indexOf("func load_json"), db.indexOf("func has_quest"));
  assert.match(load, /for key in \["quests", "dialogues", "entities", "flags"\]/);
  assert.match(load, /TYPE_DICTIONARY/);
  assert.ok(load.indexOf("is not an object\" % key") < load.indexOf("quests = data.get"), "tables validated before assignment");
  assert.match(db.slice(db.indexOf("func _ready"), db.indexOf("func load_file")), /else:\n\t\t_fail\(/);
});
