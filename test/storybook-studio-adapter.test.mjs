import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ADAPTERS, loadSnapshot } from "../server/storybook/adapter.mjs";

async function checkout(t) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "studio-adapter-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const repo = path.join(temp, "repo");
  await fs.mkdir(repo);
  execFileSync("git", ["init", "-q", repo]);
  await fs.cp(new URL("./fixtures/story/studio/", import.meta.url), path.join(repo, "studio"), { recursive: true });
  return { repo, squad: "fixture", home: path.join(temp, "vs") };
}

test("studio indexes uncommitted files and preserves the input for narrative lint", async (t) => {
  const { home, ...options } = await checkout(t);
  const previousHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = previousHome;
  });
  const index = await loadSnapshot(ADAPTERS.studio, options);
  assert.ok(index.files.includes("studio/.gdignore"));
  assert.equal(await fs.readFile(path.join(options.repo, "studio", "index.json"), "utf8"), "{}\n");
  assert.equal(index.records.filter(({ id }) => id === "npc.ada").length, 2);
  assert.equal(index.declarations.filter(({ id }) => id === "npc.ada").length, 2);
  assert.equal(index.symbols["dlg.arrival#wander"].data.text, "Mind the tide.");
  assert.equal(index.symbols["npc.keeper"].deleted, true);
  assert.equal(index.flags["beacon.has_oil"].data.default, false);

  const edge = (id, relation, ref) => index.edges.find((e) => e.source.id === id && e.relation === relation && e.ref === ref);
  assert.equal(edge("dlg.arrival#start", "choice", "wander").target.id, "dlg.arrival#wander");
  assert.equal(edge("dlg.arrival#start", "choice", "dlg.workshop#start").target.id, "dlg.workshop#start");
  assert.equal(edge("dlg.log#start", "speaker", "npc.keeper").status, "deleted");
  assert.equal(edge("quest.repair_lens", "requires-quest", "quest.calibrate_lens").status, "resolved");
  assert.equal(edge("dlg.workshop#start", "flag-set", "inspected_bench").target.id, "beacon.inspected_bench");
  assert.equal(edge("quest.light_beacon", "flag-read", "has_oil").value, true);
  assert.deepEqual(index.errors.map(({ rule, subject, location }) => [rule, subject.id, location.pointer]), [
    ["NAR010", "dlg.old_signal", "/schemaVersion"],
    ["NAR004", "dlg.workshop#start", "/nodes/start/choices/1/to"],
  ]);

  const cache = path.join(home, "cache", options.squad, "story-index.json");
  assert.deepEqual(JSON.parse(await fs.readFile(cache, "utf8")), index);
  const dialogue = path.join(options.repo, "studio/narrative/dialogue/workshop.yaml");
  const original = await fs.readFile(dialogue, "utf8");
  await fs.writeFile(dialogue, original.replace("dlg.log#missing", "dlg.log#start"));
  const updated = await ADAPTERS.studio.load({ ...options, repo: path.join(options.repo, "studio") });
  assert.ok(!updated.errors.some(({ rule }) => rule === "NAR004"));
  assert.deepEqual(JSON.parse(await fs.readFile(cache, "utf8")), updated);
});

test("studio retains malformed YAML, project schema violations and malformed goto targets as load errors", async (t) => {
  const options = await checkout(t);
  const folder = path.join(options.repo, "studio");
  await fs.writeFile(path.join(folder, "narrative/dialogue/bad.yaml"), "nodes: [\n");
  await fs.writeFile(path.join(folder, "narrative/dialogue/bad_goto.yaml"),
    "schemaVersion: 1\nid: dlg.bad_goto\nstart: route\nnodes:\n  route: { goto: dlg.log }\n");
  await fs.appendFile(path.join(folder, "entities/npc/ada.yaml"), "faction: npc.keeper\n");

  const index = await ADAPTERS.studio.load(options);
  const errorsFor = (id) => index.errors.filter(({ subject }) => subject.id === id);
  assert.equal(errorsFor("studio/narrative/dialogue/bad.yaml")[0].rule, "NAR010");
  assert.deepEqual(errorsFor("dlg.bad_goto").map(({ rule, location }) => [rule, location.pointer]),
    [["NAR010", "/nodes/route/goto"]]);
  assert.equal(errorsFor("npc.ada")[0].location.pointer, "/faction");
  assert.ok(index.records.some(({ id, valid }) => id === "npc.ada" && !valid));
});
