import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { commandStory } from "../cli/story.mjs";
import { buildStudioFiles, importEfi, testHooks } from "../server/storybook/import/efi.mjs";
import { git, makeFakeRepo } from "./storybook-fake-repo.mjs";

function setup(t) {
  const fake = makeFakeRepo();
  t.after(() => fake.cleanup());
  const out = path.join(fake.root, "studio-wt");
  git(fake.clone, "worktree", "add", "-q", "-b", "storybook/studio-import-test", out, "origin/main");
  return { ...fake, out, ref: "origin/main" };
}

function walk(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.name === ".git" ? [] :
    e.isDirectory() ? walk(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name))]).sort();
}

async function story(cwd, ...args) {
  let stdout = "", stderr = "";
  const status = await commandStory([...args, "--json"], { cwd, out: s => { stdout += s; }, err: s => { stderr += s; } });
  return { status, stdout, stderr, json: stdout ? JSON.parse(stdout) : null };
}

test("import writes the expected Studio shape", async t => {
  const { clone, out, ref } = setup(t);
  const result = await importEfi({ repo: clone, ref, out });
  const files = walk(path.join(out, "studio"));
  assert.ok(files.includes(".gdignore") && files.includes("studio.yaml"));
  assert.ok(files.includes("entities/npc/popper.yaml") && files.includes("entities/npc/doc.yaml"));
  assert.ok(files.includes("entities/loc/harbor_district.yaml") && files.includes("entities/enemy/scav.yaml"));
  assert.ok(files.includes("narrative/quests/popper_questline.yaml") && files.includes("narrative/quests/doc_questline.yaml"));
  assert.equal(result.counts.quests, 2);
  const quest = fs.readFileSync(path.join(out, "studio/narrative/quests/popper_questline.yaml"), "utf8");
  assert.match(quest, /giver: npc\.popper/);
  assert.match(quest, /id: popper_1/);
  const dialogues = files.filter(f => f.startsWith("narrative/dialogue/"));
  assert.ok(dialogues.length > 0);
  for (const f of dialogues) {
    const text = fs.readFileSync(path.join(out, "studio", f), "utf8");
    assert.match(text, /speaker: (npc)\./);
    assert.match(text, /end: true/);
    assert.doesNotMatch(text, /choices|sets:|requires:/);
  }
  // doc is both trader and squad member: one npc entity
  assert.equal(files.filter(f => /^entities\/npc\/doc\.yaml$/.test(f)).length, 1);
  assert.equal(fs.existsSync(path.join(out, "studio/narrative/flags")), false);
});

test("import is deterministic and idempotent", async t => {
  const { clone, out, ref } = setup(t);
  const first = await importEfi({ repo: clone, ref, out });
  assert.ok(first.written > 0);
  git(out, "add", "-A");
  const second = await importEfi({ repo: clone, ref, out });
  assert.equal(second.written, 0);
  assert.ok(second.files.every(f => f.status === "same"));
  assert.equal(git(out, "status", "--porcelain", "--", "studio").split("\n").filter(l => l.startsWith(" ") || l.startsWith("?")).length, 0);
  assert.deepEqual(second.files.map(f => f.path), first.files.map(f => f.path));
});

test("dry-run writes nothing, with or without --out", async t => {
  const { clone, out, ref } = setup(t);
  const before = git(out, "status", "--porcelain");
  const a = await importEfi({ repo: clone, ref, out, dryRun: true });
  const b = await importEfi({ repo: clone, ref, dryRun: true });
  assert.equal(a.written, 0);
  assert.ok(b.files.length > 0 && b.files.every(f => f.status === "new"));
  assert.equal(git(out, "status", "--porcelain"), before);
  assert.equal(fs.existsSync(path.join(out, "studio")), false);
  const cli = await story(clone, "import", "efi", "--repo", clone, "--ref", ref, "--dry-run");
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.equal(cli.json.dryRun, true);
  assert.equal(fs.existsSync(path.join(clone, "studio")), false);
});

test("import refuses the main checkout, protected branches, foreign repos and a missing --out", async t => {
  const { clone, origin, root, out, ref } = setup(t);
  await assert.rejects(importEfi({ repo: clone, ref, out: clone }), /main checkout/);
  const master = path.join(root, "master-wt");
  git(clone, "worktree", "add", "-q", "-b", "master", master, "origin/main");
  await assert.rejects(importEfi({ repo: clone, ref, out: master }), /default or a protected branch/);
  const detached = path.join(root, "detached-wt");
  git(clone, "worktree", "add", "-q", "--detach", detached, "origin/main");
  await assert.rejects(importEfi({ repo: clone, ref, out: detached }), /detached/);
  await assert.rejects(importEfi({ repo: clone, ref, out: origin }), /not a worktree of --repo/);
  await assert.rejects(importEfi({ repo: clone, ref }), /--out/);
  const cli = await story(clone, "import", "efi", "--repo", clone, "--ref", ref, "--out", clone);
  assert.equal(cli.status, 1);
  assert.match(cli.json.error, /main checkout/);
  assert.equal(fs.existsSync(path.join(clone, "studio")), false);
  assert.equal(walk(out).length, walk(out).filter(f => !f.startsWith("studio")).length);
});

test("import output passes vs story lint with no errors", async t => {
  const { clone, out, ref } = setup(t);
  const run = await story(clone, "import", "efi", "--repo", clone, "--ref", ref, "--out", out);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const lint = await story(out, "lint");
  const errors = lint.json.findings.filter(f => f.severity === "error");
  assert.deepEqual(errors, []);
  assert.equal(lint.status, 0);
});

test("usage errors", async t => {
  const { clone } = setup(t);
  assert.equal((await story(clone, "import", "efi")).status, 2);
  assert.equal((await story(clone, "import", "other", "--repo", clone)).status, 2);
});

test("import requires a dedicated import branch even when the default branch has a custom name", async t => {
  const { clone, root, ref } = setup(t);
  git(clone, "branch", "trunk", "origin/main");
  git(clone, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const trunk = path.join(root, "trunk-wt");
  git(clone, "worktree", "add", "-q", trunk, "trunk");
  await assert.rejects(importEfi({ repo: clone, ref, out: trunk }), /default or a protected branch/);
  const feature = path.join(root, "feature-wt");
  git(clone, "worktree", "add", "-q", "-b", "feature/x", feature, "origin/main");
  await assert.rejects(importEfi({ repo: clone, ref, out: feature }), /not a dedicated/);
  // origin/HEAD absent: still no fallback trust in a branch name
  git(clone, "update-ref", "-d", "refs/remotes/origin/HEAD");
  await assert.rejects(importEfi({ repo: clone, ref, out: trunk }), /default or a protected branch/);
});

test("import never writes through symlinks", async t => {
  const { clone, out, root, ref } = setup(t);
  const elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.join(out, "studio"));
  await assert.rejects(importEfi({ repo: clone, ref, out }), /symlink/);
  await assert.rejects(importEfi({ repo: clone, ref, out, dryRun: true }), /symlink/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  fs.unlinkSync(path.join(out, "studio"));

  // a symlinked subdirectory
  fs.mkdirSync(path.join(out, "studio/entities"), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(out, "studio/entities/npc"));
  await assert.rejects(importEfi({ repo: clone, ref, out }), /symlink/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.equal(fs.existsSync(path.join(out, "studio/studio.yaml")), false, "nothing is written when any destination is rejected");
  fs.unlinkSync(path.join(out, "studio/entities/npc"));

  // a symlinked file pointing at a file in another directory
  fs.mkdirSync(path.join(out, "studio"), { recursive: true });
  const victim = path.join(elsewhere, "victim.txt");
  fs.writeFileSync(victim, "keep");
  fs.symlinkSync(victim, path.join(out, "studio/studio.yaml"));
  await assert.rejects(importEfi({ repo: clone, ref, out }), /symlink/);
  assert.equal(fs.readFileSync(victim, "utf8"), "keep");
});

const ent = (kind, id, extra = {}, data = {}) => ({ id, kind, display: extra.display ?? id, links: [], data });

test("slug collisions are deterministic, order independent, and reported", () => {
  const list = [ent("item", "a.b"), ent("item", "a_b"), ent("item", "a b"), ent("item", "plain")];
  const one = buildStudioFiles(list);
  const two = buildStudioFiles([...list].reverse());
  assert.deepEqual([...one.files], [...two.files]);
  const items = [...one.files.keys()].filter(f => f.startsWith("studio/entities/item/"));
  assert.equal(items.length, 4, "no silent overwrite");
  assert.ok(items.includes("studio/entities/item/a_b.yaml"), "the id that is already a slug keeps it");
  assert.ok(items.includes("studio/entities/item/plain.yaml"));
  assert.equal(items.filter(f => /a_b_[0-9a-f]{6}\.yaml$/.test(f)).length, 2);
  assert.ok(one.warnings.some(w => /a\.b/.test(w) && /a_b/.test(w)));
  // adding another colliding id does not rename the existing ones
  const three = buildStudioFiles([...list, ent("item", "a:b")]);
  for (const f of items) assert.ok(three.files.has(f), f);
});

test("quest steps carry EFI story prose; ui rows never become dialogues", () => {
  const line = (id, rowClass, speakerKind = "trader") => ({ id, kind: "line", display: id, links: [], data: {
    text: `text ${id}`, origin: "csv", file: "data/trader_relations.json", data_path: JSON.stringify(["traders", "popper", "lines", id]), line: "1",
    speakerKind, speakerId: "popper", rowClass } });
  const { files, counts } = buildStudioFiles([
    ent("trader", "popper", { display: "Popper" }),
    { ...ent("quest_step", "popper_1", { display: "STORY-TODO: Spent Brass" }, { trader: "popper", index: 1,
      story: "STORY-TODO: Bring thirty casings.", task: { type: "deliver", item_id: "brass", qty: 30 } }) },
    line("wary", "story"), line("button", "ui"), line("flav", "flavor"), line("uisys", "ui", "squad"),
  ]);
  const quest = files.get("studio/narrative/quests/popper_questline.yaml");
  assert.match(quest, /Bring thirty casings\./);
  assert.doesNotMatch(quest, /STORY-TODO/);
  const dialogues = [...files.keys()].filter(f => f.includes("/dialogue/"));
  assert.equal(counts.dialogues, 2);
  assert.match(dialogues.map(f => path.basename(f)).sort().join(" "), /^popper_lines_flav_[0-9a-f]{6}\.yaml popper_lines_wary_[0-9a-f]{6}\.yaml$/);
});

test("the report says a re-import does not delete stale files", async t => {
  const { clone, out, ref } = setup(t);
  const result = await importEfi({ repo: clone, ref, out, dryRun: true });
  assert.match(result.note, /never deletes/);
});

test("a record's ID does not depend on whether a sibling shares its slug", () => {
  const lossy = (list) => [...buildStudioFiles(list).files.keys()].filter(f => /a_b_[0-9a-f]{6}\.yaml$/.test(f)).sort();
  const alone = lossy([ent("item", "a.b")]);
  assert.equal(alone.length, 1, "a lossy id always carries a hash");
  assert.deepEqual(lossy([ent("item", "a.b"), ent("item", "a_b")]), alone);
  assert.deepEqual(lossy([ent("item", "a_b"), ent("item", "a.b"), ent("item", "a:b")]).filter(f => alone.includes(f)), alone);
  const canon = buildStudioFiles([ent("item", "a_b")]);
  assert.ok(canon.files.has("studio/entities/item/a_b.yaml"));
  assert.ok(buildStudioFiles([ent("item", "a_b"), ent("item", "a.b")]).files.has("studio/entities/item/a_b.yaml"));
  // quest ids and step ids follow the same rule
  const step = (id) => ent("quest_step", id, {}, { trader: "popper", index: 1, task: { type: "deliver", item_id: "x", qty: 1 } });
  const questText = (steps) => buildStudioFiles([ent("trader", "popper"), ...steps]).files.get("studio/narrative/quests/popper_questline.yaml");
  assert.match(questText([step("Pop.1")]), /id: pop_1_[0-9a-f]{6}/);
  const withSibling = questText([step("Pop.1"), step("pop_1")]);
  assert.ok(questText([step("Pop.1")]).match(/id: (pop_1_[0-9a-f]{6})/)[1] === withSibling.match(/id: (pop_1_[0-9a-f]{6})/)[1]);
});

test("import refuses a hard-linked destination and leaves the other file untouched", async t => {
  const { clone, out, root, ref } = setup(t);
  fs.mkdirSync(path.join(out, "studio"), { recursive: true });
  const outside = path.join(root, "outside.txt");
  fs.writeFileSync(outside, "keep");
  fs.linkSync(outside, path.join(out, "studio/studio.yaml"));
  await assert.rejects(importEfi({ repo: clone, ref, out }), /hard-linked/);
  await assert.rejects(importEfi({ repo: clone, ref, out, dryRun: true }), /hard-linked/);
  assert.equal(fs.readFileSync(outside, "utf8"), "keep");
  assert.equal(fs.existsSync(path.join(out, "studio/.gdignore")), false, "nothing written when a destination is rejected");
});

test("changed files are replaced by rename, never truncated in place, and no temp files stay", async t => {
  const { clone, out, ref } = setup(t);
  await importEfi({ repo: clone, ref, out });
  const file = path.join(out, "studio/studio.yaml");
  fs.writeFileSync(file, "stale\n");
  const inode = fs.statSync(file).ino;
  const result = await importEfi({ repo: clone, ref, out });
  assert.equal(result.files.find(f => f.path === "studio/studio.yaml").status, "changed");
  assert.notEqual(fs.statSync(file).ino, inode);
  assert.deepEqual(walk(path.join(out, "studio")).filter(f => f.endsWith(".tmp")), []);
});

test("a remote default branch named like an import branch is refused", async t => {
  const { clone, out, ref } = setup(t);
  git(clone, "update-ref", "refs/remotes/origin/storybook/studio-import-test", "origin/main");
  git(clone, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/storybook/studio-import-test");
  await assert.rejects(importEfi({ repo: clone, ref, out }), /default or a protected branch/);
  git(clone, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  await importEfi({ repo: clone, ref, out });
});

test("a bark's dialogue ID does not change when a sibling is inserted above it or shares its slug", () => {
  const line = (n, tail, text = `text ${tail}`) => ({ id: `csv:data/trader_relations.json:${n}:x${tail}`, kind: "line", display: text, links: [], data: {
    text, origin: "csv", file: "data/trader_relations.json", data_path: JSON.stringify(["traders", "popper", "lines", tail]), line: String(n), csv_line: n,
    speakerKind: "trader", speakerId: "popper", rowClass: "story" } });
  const ids = (list) => [...buildStudioFiles([ent("trader", "popper"), ...list]).files.keys()].filter(f => f.includes("/dialogue/")).sort();
  const wary = line(20, "wary"), sore = line(21, "sore");
  const before = ids([wary, sore]);
  // a new row inserted above shifts every later line number
  const after = ids([line(19, "word"), { ...wary, id: wary.id.replace(":20:", ":21:"), data: { ...wary.data, line: "21", csv_line: 21 } },
    { ...sore, id: sore.id.replace(":21:", ":22:"), data: { ...sore.data, line: "22", csv_line: 22 } }]);
  for (const f of before) assert.ok(after.includes(f), `${f} kept after a row is inserted above`);
  assert.equal(after.length, 3);
  // a sibling sharing the derived slug leaves the first bark's ID alone, in either order; exact duplicates stay distinct
  const twin = line(30, "wary", "different text");
  assert.ok(ids([wary, twin]).includes(ids([wary])[0]));
  assert.deepEqual(ids([wary, twin]), ids([twin, wary]));
  assert.equal(ids([wary, { ...wary, id: "csv:other:1:y" }]).length, 2);
});

for (const noProcfs of [false, true]) {
  test(`a directory renamed between temp creation and rename leaves no temp file behind (procfs ${noProcfs ? "disabled" : "enabled"})`, async t => {
    const { clone, out, root, ref } = setup(t);
    let moved = null;
    testHooks.noProcfs = noProcfs;
    testHooks.afterTemp = parent => {
      moved = parent + "-moved";
      fs.renameSync(parent, moved);
    };
    t.after(() => { testHooks.afterTemp = null; testHooks.noProcfs = false; });
    await assert.rejects(importEfi({ repo: clone, ref, out }));
    testHooks.afterTemp = null;
    assert.ok(moved, "hook ran");
    assert.deepEqual(walk(root).filter(f => f.endsWith(".tmp")), []);
  });
}

test("bark IDs ignore line numbers and punctuation edits", () => {
  const row = (n, dataPath, text) => ({ id: `csv:data/x.json:${n}:${dataPath}`, kind: "line", display: text, links: [], data: {
    text, origin: "csv", file: "data/x.json", data_path: dataPath, line: String(n), csv_line: n,
    speakerKind: "trader", speakerId: "popper", rowClass: "story" } });
  const names = (list) => [...buildStudioFiles([ent("trader", "popper"), ...list]).files.keys()].filter(f => f.includes("/dialogue/")).sort();
  // empty data_path: shifting the source line keeps the name
  assert.deepEqual(names([row(7, "", "Popper grunts at you.")]), names([row(42, "", "Popper grunts at you.")]));
  assert.match(path.basename(names([row(7, "", "Popper grunts at you.")])[0]), /^popper_popper_grunts_at_you_[0-9a-f]{6}\.yaml$/);
  // empty data_path: punctuation/case does not matter (normalized text key)
  assert.deepEqual(names([row(7, "", "Popper grunts at you.")]), names([row(8, "", "popper grunts, at you!")]));
  // with a data_path, a text edit keeps the ID
  const dp = JSON.stringify(["traders", "popper", "lines", "wary"]);
  assert.deepEqual(names([row(7, dp, "He frowns.")]), names([row(9, dp, "He frowns, hard.")]));
  // a path whose components are all the speaker still names the file from the path, never the text
  const self = JSON.stringify(["traders", "popper", "popper"]);
  const one = names([row(7, self, "He frowns.")]), two = names([row(9, self, "He frowns, hard.")]);
  assert.deepEqual(one, two);
  assert.doesNotMatch(one[0], /frowns/);
  // exact duplicates stay distinct
  assert.equal(names([row(1, "", "Same."), row(2, "", "Same.")]).length, 2);
});
