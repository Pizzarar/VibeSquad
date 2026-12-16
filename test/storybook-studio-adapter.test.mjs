import "./setup/hermetic.mjs";
import { Lexer } from "yaml";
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
  const cached = JSON.parse(await fs.readFile(cache, "utf8"));
  assert.equal(index.schemaVersion, 2);
  assert.equal(cached.schemaVersion, index.schemaVersion);
  const cachedNode = cached.declarations[cached.symbols["dlg.arrival#wander"]];
  assert.equal(cachedNode.location.pointer, "/nodes/wander");
  assert.ok(!Object.hasOwn(cachedNode, "data"));
  assert.equal(cached.records[cachedNode.record].data.nodes.wander.text, "Mind the tide.");
  assert.equal(cached.declarations[cached.flags["beacon.has_oil"]].id, "beacon.has_oil");
  const liveNode = index.symbols["dlg.arrival#wander"];
  assert.equal(liveNode, index.declarations.find(({ id }) => id === liveNode.id));
  assert.equal(liveNode.data, index.records.find(({ id }) => id === "dlg.arrival").data.nodes.wander);
  assert.equal(index.symbols["loc.beacon"].kind, "location");
  const dialogue = path.join(options.repo, "studio/narrative/dialogue/workshop.yaml");
  const original = await fs.readFile(dialogue, "utf8");
  await fs.writeFile(dialogue, original.replace("dlg.log#missing", "dlg.log#start"));
  const updated = await ADAPTERS.studio.load({ ...options, repo: path.join(options.repo, "studio") });
  assert.ok(!updated.errors.some(({ rule }) => rule === "NAR004"));
  assert.deepEqual(JSON.parse(await fs.readFile(cache, "utf8")).errors, updated.errors);
});

test("studio retains malformed YAML, project schema violations and malformed goto targets as load errors", async (t) => {
  const options = await checkout(t);
  const folder = path.join(options.repo, "studio");
  await fs.writeFile(path.join(folder, "narrative/dialogue/bad.yaml"), "nodes: [\n");
  await fs.writeFile(path.join(folder, "narrative/dialogue/bad_goto.yaml"),
    "schemaVersion: 1\nid: dlg.bad_goto\nstart: route\nnodes:\n  route: { goto: dlg.log }\n");
  await fs.appendFile(path.join(folder, "schemas/entity-types/npc.yaml"), "    role: { type: string }\n");
  await fs.appendFile(path.join(folder, "entities/npc/ada.yaml"), "role: 42\n");
  await fs.writeFile(path.join(folder, "entities/npc/mismatch.yaml"),
    "schemaVersion: 1\nid: loc.mismatch\ntype: npc\nname: Mismatch\n");
  await fs.writeFile(path.join(folder, "entities/npc/guild.yaml"),
    "schemaVersion: 1\nid: fac.guild\ntype: fac\nname: Guild\n");

  const index = await ADAPTERS.studio.load(options);
  const errorsFor = (id) => index.errors.filter(({ subject }) => subject.id === id);
  assert.equal(errorsFor("studio/narrative/dialogue/bad.yaml")[0].rule, "NAR010");
  assert.deepEqual(errorsFor("dlg.bad_goto").map(({ rule, location }) => [rule, location.pointer]),
    [["NAR010", "/nodes/route/goto"]]);
  assert.equal(errorsFor("npc.ada")[0].location.pointer, "/role");
  assert.ok(index.records.some(({ id, valid }) => id === "npc.ada" && !valid));
  assert.equal(errorsFor("loc.mismatch")[0].location.pointer, "/id");
  assert.equal(index.symbols["fac.guild"].kind, "faction");
});

test("Studio caps input size per file and in aggregate", async (t) => {
  const options = await checkout(t);
  const folder = path.join(options.repo, "studio", "entities", "npc");
  const oversized = path.join(folder, "oversized.yaml");
  await fs.writeFile(oversized, "");
  await fs.truncate(oversized, 60 * 1024 * 1024);
  // Each file fits individually. Comments count against the source budget.
  const padding = ("#" + " ".repeat(1022) + "\n").repeat(250);
  for (let i = 0; i < 34; i++) {
    await fs.writeFile(path.join(folder, "padded" + i + ".yaml"),
      padding + "schemaVersion: 1\nid: npc.padded" + i + "\ntype: npc\nname: Padded\n");
  }
  const index = await ADAPTERS.studio.load(options);
  assert.ok(index.errors.some(({ rule, location, message }) =>
    rule === "NAR010" && location.file.endsWith("/oversized.yaml") && /file exceeds/.test(message)));
  assert.ok(index.errors.some(({ rule, message }) => rule === "NAR010" && /YAML total exceeds/.test(message)));
  assert.ok(index.records.some(({ id }) => /^npc\.padded/.test(id)));
});

test("Studio preserves priority inventory when unrelated entries exhaust the cap", async (t) => {
  const options = await checkout(t);
  const folder = path.join(options.repo, "studio");
  const extra = path.join(folder, "extra");
  await fs.mkdir(extra);
  const opendir = fs.opendir;
  const cap = Math.floor(8 * 1024 * 1024 / 48);
  let scanned = 0;
  t.mock.method(fs, "opendir", async (directory) => {
    if (directory !== extra && directory !== folder) return opendir(directory);
    const unrelated = { name: "extra", isDirectory: () => true, isSymbolicLink: () => false };
    return {
      async *[Symbol.asyncIterator]() {
        if (directory === folder) yield unrelated;
        else {
          // Generate empty entries without creating hundreds of thousands of files.
          for (let i = 0; i < cap + 1; i++) {
            scanned++;
            yield { ...unrelated, name: String(i), isDirectory: () => false, isFile: () => true };
          }
        }
      },
    };
  });

  const index = await ADAPTERS.studio.load(options);
  assert.ok(scanned > 0 && scanned < cap);
  assert.equal(index.truncated, true);
  assert.match(index.errors[0].message, /entry count exceeds/);
  for (const kind of ["studio", "entity-type", "flags"]) {
    assert.ok(index.records.some((record) => record.kind === kind && record.valid), kind);
  }
});

test("Studio accepts larger project schemas and keeps references when a schema exceeds its limits", async (t) => {
  const options = await checkout(t);
  const studio = path.join(options.repo, "studio");
  const list = (size) => Array.from({ length: size }, (_, i) => "category" + i);
  const write = (type, schema) => fs.writeFile(path.join(studio, "schemas/entity-types", type + ".yaml"),
    JSON.stringify({ schemaVersion: 1, type, schema }));
  for (const [type, size, categories] of [["authoring", 130, 33], ["boundary", 255, 128], ["nodes", 256, 33]]) {
    const fields = list(size);
    const properties = Object.fromEntries(fields.map((key, i) => [key, i < 20 ? { enum: list(categories) } : { type: "string" }]));
    const required = fields.slice(0, Math.min(128, fields.length));
    await write(type, { type: "object", properties, required });
    await fs.mkdir(path.join(studio, "entities", type));
    await fs.writeFile(path.join(studio, "entities", type, "valid.yaml"), JSON.stringify({
      schemaVersion: 1, id: type + ".valid", type, name: "Valid",
      ...Object.fromEntries(required.map((key) => [key, "category" + (categories - 1)])),
    }));
  }
  await write("enum_limit", { enum: list(129) });
  await write("required_limit", { required: list(129) });
  await write("type_limit", { type: Array(129).fill("string") });
  const probe = path.join(studio, "entities/authoring/invalid.yaml");
  const valid = JSON.parse(await fs.readFile(path.join(studio, "entities/authoring/valid.yaml"), "utf8"));
  await fs.writeFile(probe, JSON.stringify({ ...valid, id: "authoring.invalid", category129: 42 }));

  const index = await measureLoad(t, options);
  assert.equal(index.truncated, false);
  for (const type of ["authoring", "boundary"]) {
    assert.ok(index.records.some(({ id, kind, valid }) => id === type && kind === "entity-type" && valid));
    assert.equal(index.symbols[type + ".valid"].data.category0, type === "boundary" ? "category127" : "category32");
  }
  for (const [id, pointer] of [
    ["nodes", "/schema"], ["enum_limit", "/schema/enum"], ["required_limit", "/schema/required"],
    ["type_limit", "/schema/type"], ["authoring.invalid", "/category129"],
  ]) {
    assert.ok(index.errors.some(({ rule, subject, location }) =>
      rule === "NAR010" && subject.id === id && location.pointer === pointer), id);
  }
  assert.ok(index.edges.some(({ status }) => status === "resolved"));
  assert.ok(index.errors.some(({ rule, message }) => rule === "NAR004" && /Unknown reference/.test(message)));
});

test("Studio identifies references to invalid entities, dialogues and flags", async (t) => {
  const options = await checkout(t);
  const studio = path.join(options.repo, "studio");
  await fs.writeFile(path.join(studio, "entities/npc/broken.yaml"),
    "schemaVersion: 1\nid: npc.broken\ntype: npc\n");
  await fs.writeFile(path.join(studio, "narrative/flags/broken.yaml"),
    "schemaVersion: 1\nnamespace: broken\nflags:\n  power: { type: bool, default: 5 }\n");
  await fs.writeFile(path.join(studio, "narrative/dialogue/ref_probe.yaml"),
    "schemaVersion: 1\nid: dlg.ref_probe\nspeaker: npc.broken\nstart: entry\nnodes:\n" +
    "  entry: { goto: dlg.old_signal#start, sets: { broken.power: true, power: true } }\n");

  const index = await ADAPTERS.studio.load(options);
  const refs = index.errors.filter(({ rule, subject }) => rule === "NAR004" && subject.id.startsWith("dlg.ref_probe"));
  assert.deepEqual(refs.map(({ message }) => message), ["npc.broken", "dlg.old_signal#start", "broken.power", "power"]
    .map((ref) => "Reference target is invalid " + JSON.stringify(ref)));
});

test("Studio refuses unsupported schema keywords and does not expand aliases", async (t) => {
  const options = await checkout(t);
  const folder = path.join(options.repo, "studio");
  const schemas = {
    pattern: "properties: { name: { pattern: '^A' } }",
    patternProperties: "additionalProperties: { patternProperties: { '^A': { type: string } } }",
    format: "properties: { name: { format: email } }",
    uniqueItems: "properties: { bag: { type: array, uniqueItems: true } }",
    allOf: "properties: { name: { allOf: [{ type: string }] } }",
  };
  for (const [keyword, body] of Object.entries(schemas)) {
    await fs.writeFile(path.join(folder, "schemas/entity-types", keyword + ".yaml"),
      "schemaVersion: 1\ntype: npc\nschema:\n  " + body + "\n");
  }
  await fs.writeFile(path.join(folder, "entities/npc/aliases.yaml"),
    "schemaVersion: 1\nid: npc.aliases\ntype: npc\nname: &name Ada\nextra: *name\n");

  await fs.appendFile(path.join(folder, "entities/npc/ada.yaml"), "bag: [{ id: 1 }, { id: 2 }]\n");

  const index = await ADAPTERS.studio.load(options);
  assert.equal(index.symbols["npc.ada"].data.bag.length, 2);
  for (const keyword of Object.keys(schemas)) {
    assert.ok(index.errors.some(({ rule, location, message }) =>
      rule === "NAR010" && location.file.endsWith("/" + keyword + ".yaml") &&
      location.pointer.endsWith("/" + keyword) && message.includes(keyword)));
  }
  assert.ok(index.errors.some(({ rule, location, message }) =>
    rule === "NAR010" && location.file.endsWith("/aliases.yaml") && /alias/i.test(message)));
});

test("Studio rejects traversal and refuses symlinks in Studio and cache paths", async (t) => {
  const options = await checkout(t);
  const folder = path.join(options.repo, "studio");
  await assert.rejects(ADAPTERS.studio.load({ ...options, squad: "../fixture" }), /Invalid Storybook Squad ID/);
  for (const studioDir of ["../studio", "studio/../studio", "studio\\..\\studio", folder]) {
    await assert.rejects(ADAPTERS.studio.load({ ...options, studioDir }), /inside the main checkout/);
  }
  await assert.rejects(ADAPTERS.studio.load({ ...options, home: path.join(folder, "home") }), /outside studio/);
  if (process.platform === "win32") return; // Symlink creation can require host privileges.

  const dialogue = path.join(folder, "narrative/dialogue");
  await fs.symlink(path.join(dialogue, "arrival.yaml"), path.join(dialogue, "linked.yaml"));
  await fs.symlink(dialogue, path.join(folder, "linked-dir"));
  await fs.symlink(folder, path.join(options.repo, "linked-root"));
  await fs.symlink(folder, options.home);
  await assert.rejects(ADAPTERS.studio.load(options), /outside studio/);
  await assert.rejects(fs.stat(path.join(folder, "cache")), { code: "ENOENT" });

  const home = options.home + "-real";
  const index = await ADAPTERS.studio.load({ ...options, home });
  assert.deepEqual(index.errors.filter(({ message }) => /Symbolic links/.test(message))
    .map(({ location }) => location.file).sort(), [
    "studio/linked-dir", "studio/narrative/dialogue/linked.yaml",
  ]);
  const linked = await ADAPTERS.studio.load({ ...options, home, studioDir: "linked-root" });
  assert.equal(linked.records.length, 0);
  assert.equal(linked.errors[0].rule, "NAR010");
  assert.match(linked.errors[0].message, /Symbolic links/);
});

test("Studio reports a file in place of the Studio directory", async (t) => {
  const options = await checkout(t);
  await fs.writeFile(path.join(options.repo, "not-a-directory"), "");
  const index = await ADAPTERS.studio.load({ ...options, studioDir: "not-a-directory" });
  assert.equal(index.records.length, 0);
  assert.equal(index.errors[0].rule, "NAR010");
  assert.match(index.errors[0].message, /ENOTDIR/);
});

test("Studio retains readable siblings of an unreadable directory", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async (t) => {
  const options = await checkout(t);
  const unreadable = path.join(options.repo, "studio/narrative/quests");
  try {
    await fs.chmod(unreadable, 0);
    const index = await ADAPTERS.studio.load(options);
    assert.ok(index.errors.some(({ rule, location, message }) =>
      rule === "NAR010" && location.file === "studio/narrative/quests" && /EACCES/.test(message)));
    assert.ok(index.records.some(({ id }) => id === "dlg.arrival"));
    assert.equal(index.truncated, true);
    assert.equal(index.edges.length, 0);
  } finally {
    await fs.chmod(unreadable, 0o700);
  }
});

test("Studio accepts supported schemas for fields named like unsupported keywords", async (t) => {
  const options = await checkout(t);
  const folder = path.join(options.repo, "studio");
  await fs.appendFile(path.join(folder, "schemas/entity-types/npc.yaml"),
    "    pattern: { type: string }\n    format: { type: string }\n" +
    "    uniqueItems: { type: array, items: { type: integer } }\n");
  await fs.appendFile(path.join(folder, "entities/npc/ada.yaml"),
    "pattern: Spots\nformat: Painted\nuniqueItems: [1, 2]\n");

  const index = await ADAPTERS.studio.load(options);
  const schema = index.records.find(({ kind, id }) => kind === "entity-type" && id === "npc");
  assert.equal(schema.valid, true);
  assert.equal(index.symbols["npc.ada"].data.pattern, "Spots");

  await fs.writeFile(path.join(folder, "entities/npc/ada_copy.yaml"),
    "schemaVersion: 1\nid: npc.invalid\ntype: npc\nname: Invalid\nuniqueItems: [wrong]\n");
  const updated = await ADAPTERS.studio.load(options);
  assert.ok(updated.errors.some(({ rule, subject, location }) =>
    rule === "NAR010" && subject.id === "npc.invalid" && location.pointer === "/uniqueItems/0"));
});

test("Studio requires faction and home references to resolve to the appropriate kinds", async (t) => {
  const options = await checkout(t);
  await fs.writeFile(path.join(options.repo, "studio/entities/npc/check_links.yaml"),
    "schemaVersion: 1\nid: npc.check_links\ntype: npc\nname: Link check\n" +
    "faction: npc.keeper\nhome: npc.ada\n");

  const index = await ADAPTERS.studio.load(options);
  const errors = index.errors.filter(({ subject }) => subject.id === "npc.check_links");
  assert.deepEqual(errors.map(({ rule, location }) => [rule, location.pointer]),
    [["NAR004", "/faction"], ["NAR004", "/home"]]);
  assert.ok(errors[0].message.includes("faction"));
  assert.ok(errors[1].message.includes("location"));
  const home = index.edges.find(({ source, relation }) => source.id === "npc.ada" && relation === "home");
  assert.equal(home.target.kind, "location");
});

async function measureLoad(t, options) {
  const start = performance.now();
  let last = start;
  let longestTick = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    longestTick = Math.max(longestTick, now - last);
    last = now;
  }, 1);
  try {
    const index = await ADAPTERS.studio.load(options);
    longestTick = Math.max(longestTick, performance.now() - last);
    const cache = await fs.stat(path.join(options.home, "cache", options.squad, "story-index.json"));
    t.diagnostic(`load ${Math.round(performance.now() - start)} ms, max 1 ms timer gap ${Math.round(longestTick)} ms, cache ${cache.size} bytes`);
    assert.ok(cache.size <= 64 * 1024 * 1024);
    return index;
  } finally {
    clearInterval(timer);
  }
}

test("Studio checks a maximum-width mapping and rejects duplicate keys before conversion", async (t) => {
  const options = await checkout(t);
  const folder = path.join(options.repo, "studio", "entities", "npc");
  const mapping = (count) => Array.from({ length: count }, (_, i) => "key" + i + ": 0").join(",");
  const write = (id, data) => fs.writeFile(path.join(folder, id + ".yaml"),
    "schemaVersion: 1\nid: npc." + id + "\ntype: npc\nname: Probe\n" + data + "\n");
  await write("wide", "extra: {" + mapping(2048) + "}");
  await write("wider", "extra: {" + mapping(2049) + "}");
  await write("duplicate", "extra: {" + mapping(2047) + ',"key0": 1}');
  await write("deep", "extra: " + "[".repeat(40) + "0" + "]".repeat(40));
  await write("tokens", "extra: [" + Array(70_000).fill("0").join(", ") + "]");
  await write("anchor", "extra: &sample { key: 1 }\ncopy: *sample");
  const index = await measureLoad(t, options);
  const wide = index.records.find(({ id }) => id === "npc.wide");
  assert.ok(wide?.valid, JSON.stringify(index.errors));
  assert.equal(Object.keys(wide.data.extra).length, 2048);
  assert.equal(index.truncated, true);
  assert.equal(index.edges.length, 0);
  for (const [id, message] of [
    ["wider", "mapping key limit"], ["duplicate", 'Duplicate YAML key "key0"'],
    ["deep", "nesting limit"], ["tokens", "file token limit"], ["anchor", "aliases are not supported"],
  ]) {
    assert.ok(index.errors.some((error) =>
      error.rule === "NAR010" && error.location.file.endsWith("/" + id + ".yaml") && error.message.includes(message)), id);
    assert.equal(index.symbols["npc." + id], undefined);
  }
});

test("Studio limits aggregate token work across individually valid files", async (t) => {
  const options = await checkout(t);
  const folder = path.join(options.repo, "studio", "entities", "npc");
  const sequence = Array(30_000).fill("0").join(", ");
  for (let i = 0; i < 50; i++) {
    await fs.writeFile(path.join(folder, "batch" + i + ".yaml"),
      "schemaVersion: 1\nid: npc.batch" + i + "\ntype: npc\nname: Probe\nvalues: [" + sequence + "]\n");
  }
  const index = await measureLoad(t, options);
  assert.ok(index.errors.some(({ message }) => /token budget exceeded/.test(message)));
  assert.ok(index.records.some(({ id }) => id === "npc.batch0"));
  assert.ok(index.records.some(({ kind }) => kind === "studio"));
  assert.ok(index.records.some(({ kind }) => kind === "entity-type"));
  assert.ok(index.records.some(({ kind }) => kind === "flags"));
  assert.equal(index.truncated, true);
  assert.ok(!index.errors.some(({ rule }) => rule === "NAR004"));
});

test("Studio caps the graph and the number of reported errors", async (t) => {
  const options = await checkout(t);
  const quests = path.join(options.repo, "studio", "narrative", "quests");
  for (let i = 0; i < 17; i++) {
    await fs.writeFile(path.join(quests, "links" + i + ".yaml"),
      "schemaVersion: 1\nid: quest.links" + i + "\ntitle: Probe\nsteps: []\noutcomes: []\nrequires: { quests: [" +
      Array(750).fill("quest.light_beacon").join(", ") + "] }\n");
  }
  const full = await measureLoad(t, options);
  assert.ok(full.edges.length > 12_000);
  assert.equal(full.truncated, false);
  assert.ok(full.records.some(({ id }) => id === "quest.links16"));

  const diagnostics = { ...options, studioDir: "diagnostics" };
  const folder = path.join(options.repo, diagnostics.studioDir, "narrative", "quests");
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "links.yaml"),
    "schemaVersion: 1\nid: quest.links\ntitle: Probe\nsteps: []\noutcomes: []\nrequires: { quests: [" +
    Array(600).fill("quest.missing").join(", ") + "] }\n");
  const limited = await measureLoad(t, diagnostics);
  assert.equal(limited.edges.length, 600);
  assert.equal(limited.errors.length, 254);
  assert.match(limited.errors.at(-1).message, /diagnostic limit reached/);

  await fs.writeFile(path.join(folder, "links.yaml"),
    "schemaVersion: 1\nid: quest." + "s".repeat(3000) +
    "\ntitle: Probe\nsteps: []\noutcomes: []\nrequires: { quests: [" +
    Array(600).fill("quest.missing").join(", ") + "] }\n");
  const largeDiagnostics = await measureLoad(t, diagnostics);
  assert.equal(largeDiagnostics.edges.length, 600);
  assert.ok(largeDiagnostics.errors.length < 256);
  assert.ok(Buffer.byteLength(JSON.stringify(largeDiagnostics.errors)) <= 256 * 1024);
  assert.match(largeDiagnostics.errors.at(-1).message, /diagnostic limit reached/);

  await fs.writeFile(path.join(folder, "target.yaml"),
    "schemaVersion: 1\nid: quest.target\ntitle: Target\nsteps: []\noutcomes: []\n");
  await fs.writeFile(path.join(folder, "links.yaml"),
    "schemaVersion: 1\nid: quest." + "s".repeat(35_000) +
    "\ntitle: Probe\nsteps: []\noutcomes: []\nrequires: { quests: [quest.missing, " +
    Array(1600).fill("quest.target").join(", ") + "] }\n");
  const largeMetadata = await measureLoad(t, diagnostics);
  assert.ok(largeMetadata.errors.some(({ message }) => /graph limit exceeded/.test(message)));
  assert.equal(largeMetadata.edges.length, 0);
  assert.ok(!largeMetadata.errors.some(({ rule }) => rule === "NAR004"));
});

test("Studio keeps cache size bounded near the source and parsed byte budgets", async (t) => {
  const options = await checkout(t);
  const folder = path.join(options.repo, "studio", "entities", "npc");
  const prose = "x".repeat(250 * 1024);
  for (let i = 0; i < 32; i++) {
    await fs.writeFile(path.join(folder, "notes" + i + ".yaml"),
      "schemaVersion: 1\nid: npc.notes" + i + "\ntype: npc\nname: Probe\nnotes: >-\n  " + prose + "\n");
  }
  const index = await measureLoad(t, options);
  assert.equal(index.records.filter(({ id }) => /^npc\.notes/.test(id)).length, 32);
  assert.ok(!index.errors.some(({ message }) => /total exceeds/.test(message)));

  // Quoted content is compact on disk and expands when encoded in JSON.
  for (let i = 0; i < 32; i++) {
    await fs.writeFile(path.join(folder, "notes" + i + ".yaml"),
      "schemaVersion: 1\nid: npc.notes" + i + "\ntype: npc\nname: Probe\nnotes: >-\n  " +
      '"'.repeat(180 * 1024) + "\n");
  }
  const expanded = await measureLoad(t, options);
  assert.ok(expanded.errors.some(({ message }) => /Parsed Studio YAML total exceeds/.test(message)));
});

test("Studio loads 8 MiB of small records alongside a long-running dismissal history", async (t) => {
  const options = await checkout(t);
  const studio = path.join(options.repo, "studio");
  const npcs = path.join(studio, "entities/npc");
  const dismissals = path.join(studio, "findings/dismissed");
  await fs.mkdir(dismissals, { recursive: true });
  let fixtureBytes = 0;
  for (const file of (await fs.readdir(studio, { recursive: true, withFileTypes: true }))) {
    if (file.isFile() && /\.ya?ml$/.test(file.name)) {
      fixtureBytes += (await fs.stat(path.join(file.parentPath, file.name))).size;
    }
  }
  const budget = 8 * 1024 * 1024;
  const smallNpcCount = 2100;
  const npcCount = 16_000;
  const notes = "The keeper logs every visitor and records which road they followed. ";
  let storyBytes = fixtureBytes;
  for (let start = 0; start < npcCount; start += 100) {
    await Promise.all(Array.from({ length: 100 }, (_, offset) => {
      const i = start + offset;
      const id = String(i).padStart(5, "0");
      const base = "schemaVersion: 1\nid: npc.local_" + id + "\ntype: npc\nname: Local scout\n";
      const withNotes = base + "home: loc.beacon\nnotes: ";
      const target = 592;
      const source = i < smallNpcCount ? base : withNotes + notes.repeat(9).slice(0, target - withNotes.length - 1) + "\n";
      storyBytes += Buffer.byteLength(source);
      return fs.writeFile(path.join(npcs, id + ".yaml"), source);
    }));
  }
  assert.ok(storyBytes > budget * 0.98 && storyBytes <= budget, storyBytes);
  const dismissalCount = 8000;
  const dismissal = "schemaVersion: 1\nby: editor\nat: 2026-12-16T00:00:00Z\nreason: Intentional side story\n";
  for (let start = 0; start < dismissalCount; start += 100) {
    await Promise.all(Array.from({ length: 100 }, (_, offset) => fs.writeFile(
      path.join(dismissals, (start + offset).toString(16).padStart(40, "0") + ".yaml"), dismissal)));
  }

  const index = await measureLoad(t, options);
  t.diagnostic(`scale ${storyBytes} story bytes, ${npcCount} NPCs, ${dismissalCount} dismissals, ${index.declarations.length} declarations, ${index.edges.length} edges`);
  assert.equal(index.truncated, false);
  assert.equal(index.records.filter(({ kind, valid }) => kind === "dismissal" && valid).length, dismissalCount);
  assert.equal(index.records.filter(({ id, valid }) => id.startsWith("npc.local_") && valid).length, npcCount);
  assert.deepEqual(index.errors.map(({ rule }) => rule), ["NAR010", "NAR004"]);
});

test("A dismissal file limit leaves the story graph available", async (t) => {
  const options = await checkout(t);
  const dismissals = path.join(options.repo, "studio/findings/dismissed");
  await fs.mkdir(dismissals, { recursive: true });
  await fs.writeFile(path.join(dismissals, "a".repeat(40) + ".yaml"), "#".repeat(256 * 1024 + 1));
  const index = await ADAPTERS.studio.load(options);
  assert.equal(index.truncated, false);
  assert.ok(index.edges.some(({ status }) => status === "resolved"));
  assert.ok(index.errors.some(({ message }) => /Studio dismissals incomplete/.test(message)));
});

test("Studio loads a dialogue-heavy project near the source budget with no errors", async (t) => {
  const options = { ...await checkout(t), studioDir: "scale" };
  const folder = path.join(options.repo, options.studioDir);
  const dialogues = path.join(folder, "narrative/dialogue");
  const flags = path.join(folder, "narrative/flags");
  await fs.mkdir(dialogues, { recursive: true });
  await fs.mkdir(flags, { recursive: true });
  await fs.writeFile(path.join(folder, "studio.yaml"), "schemaVersion: 1\ngodotRoot: ..\npacks: [narrative]\n");
  await fs.writeFile(path.join(flags, "world.yaml"), "schemaVersion: 1\nnamespace: world\nflags:\n  heard: { type: bool, default: false }\n");
  let sourceBytes = 0;
  let tokens = 0;
  const dialogueCount = 1480;
  for (let i = 0; i < dialogueCount; i++) {
    const lines = ["schemaVersion: 1", "id: dlg.tree" + i, "start: n0", "nodes:"];
    for (let j = 0; j < 20; j++) {
      lines.push("  n" + j + ":", "    text: The scout describes the path through the old forest.",
        "    choices:", "      - text: Follow the path", "        to: n" + ((j + 1) % 20),
        "        requires: { flags: { world.heard: false } }",
        "      - text: Talk to the next scout", "        to: dlg.tree" + ((i + 1) % dialogueCount) + "#n0",
        "        sets: { world.heard: true }");
    }
    const source = lines.join("\n") + "\n";
    sourceBytes += Buffer.byteLength(source);
    for (const _token of new Lexer().lex(source)) tokens++;
    await fs.writeFile(path.join(dialogues, "tree" + i + ".yaml"), source);
  }
  const index = await measureLoad(t, options);
  t.diagnostic(`scale ${sourceBytes} dialogue bytes, ${tokens} tokens, ${index.declarations.length} declarations, ${index.edges.length} edges`);
  assert.ok(sourceBytes > 8 * 1024 * 1024 * 0.99);
  assert.deepEqual(index.errors, []);
  assert.equal(index.truncated, false);
  assert.equal(index.declarations.length, dialogueCount * 21 + 1);
  assert.equal(index.edges.length, dialogueCount * 81);
  assert.ok(index.edges.every(({ status }) => status === "resolved"));
});

test("Studio reports oversized paths and a missing config alongside a reserved truncation notice", async (t) => {
  const options = { ...await checkout(t), studioDir: "partial" };
  const folder = path.join(options.repo, options.studioDir);
  const longPath = ["x".repeat(200), "y".repeat(200), "z".repeat(110)].join("/");
  await fs.mkdir(path.join(folder, longPath), { recursive: true });
  await fs.mkdir(path.join(folder, "entities/npc"), { recursive: true });
  await fs.mkdir(path.join(folder, "schemas/entity-types"), { recursive: true });
  await fs.writeFile(path.join(folder, "schemas/entity-types/npc.yaml"),
    "schemaVersion: 1\ntype: npc\nschema: { properties: { age: { type: integer } } }\n");
  await fs.writeFile(path.join(folder, "entities/npc/invalid.yaml"),
    "schemaVersion: 1\nid: npc.invalid\ntype: npc\nname: Invalid\nage: wrong\n");
  for (let i = 0; i < 260; i++) {
    await fs.writeFile(path.join(folder, "entities/npc", "bad" + i + ".yaml"), "schemaVersion: 99\n");
  }
  const index = await ADAPTERS.studio.load(options);
  assert.ok(index.truncated);
  assert.match(index.errors[0].message, /Studio index truncated/);
  assert.ok(index.errors.some(({ location }) => location.file === "partial/" + longPath));
  assert.ok(index.errors.some(({ message }) => /Missing studio.yaml/.test(message)));
  assert.ok(index.errors.some(({ message }) => /diagnostic limit reached/.test(message)));
  assert.ok(index.records.some(({ id, valid }) => id === "npc.invalid" && !valid));
  assert.equal(index.edges.length, 0);
});
