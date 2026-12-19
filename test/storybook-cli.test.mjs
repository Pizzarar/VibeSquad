import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { commandStory } from "../cli/story.mjs";

const vs = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));

async function checkout(t) {
  const base = process.env.VS_TEST_TMPDIR || os.tmpdir();
  const repo = await fs.mkdtemp(path.join(base, "studio-cli-"));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  async function story(code, ...args) {
    let stdout = "";
    let stderr = "";
    const status = await commandStory([...args, "--json"], {
      cwd: repo, out: value => { stdout += value; }, err: value => { stderr += value; },
    });
    assert.equal(status, code, stdout + stderr);
    assert.equal(stderr, "");
    return JSON.parse(stdout);
  }
  return { repo, story };
}

test("vs story dispatches from the public CLI and lists the commands", async t => {
  const { repo } = await checkout(t);
  const call = (...args) => spawnSync(process.execPath, [vs, ...args], { cwd: repo, encoding: "utf8" });
  const global = call("--help");
  assert.equal(global.status, 0, global.stderr);
  assert.match(global.stdout, /vs story build/);
  const help = call("story", "--help", "--json");
  assert.equal(help.status, 0, help.stderr);
  assert.equal(JSON.parse(help.stdout).usage.length, 10);
  // `path` runs the shared path model (test/storybook-path.test.mjs): an empty checkout has no such target.
  const missing = call("story", "path", "--to", "quest.beacon", "--json");
  assert.equal(missing.status, 1, missing.stderr);
  assert.deepEqual(JSON.parse(missing.stdout), { error: "Unknown path target quest.beacon.", code: "missing-target" });
  const preset = call("story", "path", "--to", "quest.beacon", "--flags", "mill.ready=true", "--json");
  assert.equal(preset.status, 1, preset.stderr);
  assert.equal(JSON.parse(preset.stdout).code, "unknown-flag");
});

test("init, all scaffolds, flag namespace edits, and a repeatable Godot build", async t => {
  const { repo, story } = await checkout(t);
  const initial = await story(0, "init", "--starter", "rpg");
  assert.ok(initial.files.includes(path.join("studio", "schemas", "entity-types", "fac.yaml")));
  assert.equal(await fs.readFile(path.join(repo, "studio", ".gdignore"), "utf8"), "");
  const config = await fs.readFile(path.join(repo, "studio", "studio.yaml"), "utf8");
  await story(1, "init", "--starter", "action");
  assert.equal(await fs.readFile(path.join(repo, "studio", "studio.yaml"), "utf8"), config);

  await story(0, "new", "entity", "npc.keeper");
  await story(0, "new", "dialogue", "dlg.greet");
  await story(0, "new", "quest", "bring_lantern");
  const first = await story(0, "new", "flag", "pier.ready");
  const flagFile = path.join(repo, first.file);
  await fs.appendFile(flagFile, "# Keep this comment.\n");
  await story(0, "new", "flag", "pier.visited");
  const flagSource = await fs.readFile(flagFile, "utf8");
  assert.match(flagSource, /# Keep this comment/);
  assert.deepEqual(Object.keys(parse(flagSource).flags), ["ready", "visited"]);
  await story(1, "new", "flag", "pier.ready");
  await story(1, "new", "entity", "../../escape");
  await story(0, "lint");

  const built = await story(0, "build");
  assert.equal(built.file, "story.json");
  const target = path.join(repo, built.file);
  const contents = await fs.readFile(target, "utf8");
  const data = JSON.parse(contents);
  assert.equal(data.schemaVersion, 1);
  assert.ok(data.quests["quest.bring_lantern"]);
  assert.equal(data.dialogues["dlg.greet"].nodes.start.end, true);
  assert.deepEqual(Object.keys(data.flags), ["pier.ready", "pier.visited"]);
  await story(0, "build");
  assert.equal(await fs.readFile(target, "utf8"), contents);
  await story(1, "build", "--out", "studio/story.json");
  await story(1, "build", "--out", "../story.json");
});

test("fixture lint findings, references, full-text search and flag ledger come from Studio", async t => {
  const { repo, story } = await checkout(t);
  await fs.cp(new URL("./fixtures/story/studio/", import.meta.url), path.join(repo, "studio"), { recursive: true });
  const lint = await story(1, "lint");
  const manifest = parse(await fs.readFile(new URL("./fixtures/story/violations.yaml", import.meta.url), "utf8"));
  assert.deepEqual(lint.findings.map(f => [f.rule, f.location.file, f.subject.id]).sort(),
    manifest.violations.map(f => [f.rule, f.file, f.subject]).sort());
  const byRule = await story(1, "lint", "--rule", "NAR001");
  assert.ok(byRule.findings.length);
  assert.ok(byRule.findings.every(f => f.rule === "NAR001"));
  const query = await story(0, "query", "dlg.arrival#start");
  assert.equal(query.node.data.text, "The beacon has gone dark.");
  assert.ok(query.outbound.some(edge => edge.target?.id === "dlg.workshop#start"));
  const refs = await story(0, "refs", "dlg.workshop#start");
  assert.ok(refs.inbound.some(edge => edge.source.id === "dlg.arrival#start"));
  const found = await story(0, "find", "the WORKSHOP");
  assert.ok(found.matches.some(match => match.id === "dlg.arrival#start"));
  const ledger = await story(0, "flags");
  const read = ledger.flags.find(flag => flag.id === "beacon.has_oil");
  const written = ledger.flags.find(flag => flag.id === "beacon.inspected_bench");
  assert.ok(read.reads.some(edge => edge.source.id === "quest.light_beacon"));
  assert.ok(written.sets.some(edge => edge.source.id === "dlg.workshop#start"));
  assert.deepEqual((await story(0, "flags", "has_oil")).flags, [read]);
  await story(1, "build");
  await assert.rejects(fs.stat(path.join(repo, "story.json")), { code: "ENOENT" });
});

test("a truncated index reports diagnostics and rejects lookups and builds", async t => {
  const { repo, story } = await checkout(t);
  await story(0, "init", "--starter", "empty");
  const result = await story(0, "new", "dialogue", "greet");
  await fs.writeFile(path.join(repo, result.file), " ".repeat(257 * 1024));
  const lint = await story(1, "lint");
  assert.equal(lint.truncated, true);
  assert.ok(lint.findings.some(f => /Studio index truncated/.test(f.message)));
  assert.equal((await story(1, "lint", "--rule", "NAR001")).truncated, true);
  for (const args of [["query", "dlg.greet"], ["refs", "dlg.greet"], ["find", "greet"], ["flags"]]) {
    const failure = await story(1, ...args);
    assert.equal(failure.truncated, true);
    assert.match(failure.error, /Studio index truncated/);
  }
  assert.equal((await story(1, "build")).truncated, true);
});
