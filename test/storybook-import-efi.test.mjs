import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { commandStory } from "../cli/story.mjs";
import { importEfi } from "../server/storybook/import/efi.mjs";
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
  await assert.rejects(importEfi({ repo: clone, ref, out: master }), /master checked out/);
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
