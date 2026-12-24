import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listPreviews, previewBadge } from "../server/branch-preview.mjs";
import { addHit, listHits, reopenCardHits, resolveHit, verifyHit } from "../server/preview-hits.mjs";
import { listTryOptions } from "../server/try-builds.mjs";

const tmp = process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp", "hub302");
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
const project = "demo";

function fixture(t) {
  mkdirSync(tmp, { recursive: true });
  const base = mkdtempSync(join(tmp, "tg-")), repoRoot = join(base, "repo"), home = join(base, "home");
  for (const dir of [repoRoot, join(home, "branch-previews", project), join(home, "preview-hits")]) mkdirSync(dir, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  git(repoRoot, "init", "-q", "-b", "master");
  writeFileSync(join(repoRoot, "vite.config.js"), "export default {};\n"); // Only a web project has things to try.
  git(repoRoot, "add", "-A");
  git(repoRoot, "commit", "-q", "-m", "one");
  return { repoRoot, home, sha: git(repoRoot, "rev-parse", "HEAD"), previews: join(home, "branch-previews", project), hits: join(home, "preview-hits", `${project}.json`) };
}

test("one damaged preview file is skipped and kept, and the rest still list", async t => {
  const f = fixture(t);
  const good = { project, ref: "master", pinnedSha: f.sha, pid: null };
  writeFileSync(join(f.previews, "b-good.json"), JSON.stringify(good));
  git(f.repoRoot, "branch", "already-landed"); // A blank ref would match every branch and bring this one back.
  const bad = { "a-cut.json": JSON.stringify(good).slice(0, 20), "c-empty.json": "", "d-null.json": "null", "e-list.json": "[]", "f-noref.json": "{}", "g-blank.json": JSON.stringify({ ...good, ref: "" }), "h-space.json": JSON.stringify({ ...good, ref: " " }) };
  for (const [name, text] of Object.entries(bad)) writeFileSync(join(f.previews, name), text);

  assert.deepEqual(listPreviews(project, { home: f.home }), [{ ...good, running: false }]);
  assert.deepEqual((await listTryOptions({ project, repoRoot: f.repoRoot, home: f.home })).map(item => item.ref), ["master"]);
  for (const [name, text] of Object.entries(bad)) assert.equal(readFileSync(join(f.previews, name), "utf8"), text);
});

test("a hits file of the wrong shape reads as no hits and is never written over", async t => {
  const f = fixture(t);
  const saved = { id: "hit_1", ref: "master", status: "open", text: "kept" };
  for (const shape of [{}, null, [], [saved], 7, { hits: null }, { hits: { hit_1: saved } }, { hits: "x" }]) {
    const text = JSON.stringify(shape);
    writeFileSync(f.hits, text);
    assert.deepEqual(listHits(project, { home: f.home }), [], text);
    assert.equal(previewBadge({ project, ref: "master", repoRoot: f.repoRoot, pinnedSha: f.sha, home: f.home }).resolved, 0, text);
    await assert.rejects(addHit({ project, ref: "master", sha: f.sha, text: "new", home: f.home }), { code: "BAD_STORE" }, text);
    await assert.rejects(resolveHit({ project, id: "hit_1", resolvedSha: f.sha, home: f.home }), { code: "BAD_STORE" }, text);
    await assert.rejects(reopenCardHits(project, "idea-1", { home: f.home }), { code: "BAD_STORE" }, text);
    assert.equal(readFileSync(f.hits, "utf8"), text);
  }
  assert.equal(existsSync(`${f.hits}.lock`), false);

  writeFileSync(f.hits, JSON.stringify({ hits: [null, saved, { ...saved, id: "hit_2", status: "resolved", resolvedSha: 5 }] }));
  assert.deepEqual(listHits(project, { home: f.home }).map(hit => hit.id), ["hit_1", "hit_2"], "one bad entry does not hide the others");
  assert.equal(previewBadge({ project, ref: "master", repoRoot: f.repoRoot, pinnedSha: f.sha, home: f.home }).resolved, 0);
});

test("entries that are not hits are skipped by every write and stay in the file", async t => {
  const f = fixture(t), scope = { project, home: f.home, log: () => {} };
  const root = join(f.home, "scratch");
  mkdirSync(root);
  const hit = { id: "hit_1", project, ref: "master", sha: f.sha, status: "open", text: "kept", repro: ["npm", "test"], meta: { reportId: "idea-1" } };
  writeFileSync(f.hits, JSON.stringify({ schemaVersion: 1, project, hits: [null, hit, 7, "lost?"] }));
  const saved = () => JSON.parse(readFileSync(f.hits, "utf8")).hits.map(item => item?.id ?? item);

  const resolved = await resolveHit({ ...scope, id: "hit_1", resolvedSha: f.sha });
  assert.equal(resolved.status, "resolved");
  assert.deepEqual(listHits(project, { home: f.home })[0].commitmentSync, resolved.commitmentSync, "the follow-up save lands too");
  assert.equal(await reopenCardHits(project, "idea-1", { home: f.home }), 1);
  const verified = await verifyHit({ ...scope, id: "hit_1", repoRoot: f.repoRoot, root, run: async () => ({ code: 0, timedOut: false }) });
  assert.equal(verified.status, "resolved");
  assert.equal(listHits(project, { home: f.home })[0].status, "resolved");
  assert.deepEqual(saved(), [null, "hit_1", 7, "lost?"]);
  const added = await addHit({ project, ref: "master", sha: f.sha, text: "new", home: f.home });
  assert.deepEqual(saved(), [null, "hit_1", 7, "lost?", added.id]);
});
