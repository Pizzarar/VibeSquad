import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listPreviews, plainSubject, stopPreview } from "../server/branch-preview.mjs";
import { addHit, listHits, reopenCardHits, resolveHit } from "../server/preview-hits.mjs";
import { buildReturnDigest } from "../server/return-digest.mjs";
import { resolveTeamsFilePath } from "../server/teams-file.mjs";
import { fixedCards, listTryOptions, startTryBuild } from "../server/try-builds.mjs";

const tmp = process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp", "hub-fin-try");
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
const build = async cwd => { mkdirSync(join(cwd, "dist"), { recursive: true }); writeFileSync(join(cwd, "dist", "index.html"), "<!doctype html><head></head><h1>app</h1>"); };

test("a branch goes from the list to a running build, a recorded fix shows on the newer one, and a failure reads plainly", async t => {
  mkdirSync(tmp, { recursive: true });
  const base = mkdtempSync(join(tmp, "tb-")), repoRoot = join(base, "repo"), root = join(base, "scratch"), home = join(base, "home"), project = "demo";
  for (const dir of [repoRoot, root, home]) mkdirSync(dir);
  t.after(async () => {
    for (const preview of listPreviews(project, { home })) await stopPreview({ project, ref: preview.ref, repoRoot, root, home }).catch(() => {});
    rmSync(base, { recursive: true, force: true });
  });
  git(repoRoot, "init", "-q", "-b", "master");
  git(repoRoot, "commit", "-q", "--allow-empty", "-m", "feat(core): first look (@demo x)");
  git(repoRoot, "branch", "already-landed");
  git(repoRoot, "checkout", "-q", "-b", "slower-roach");
  git(repoRoot, "commit", "-q", "--allow-empty", "-m", "feat(fight): slower roach (@demo slower-roach)");
  const scope = { project, repoRoot, home }, start = { ...scope, root, build, ref: "slower-roach" };

  const options = await listTryOptions(scope);
  assert.deepEqual(options.map(({ ref, title, state, landed }) => ({ ref, title, state, landed })), [
    { ref: "slower-roach", title: "Slower roach", state: "ready", landed: undefined },
    { ref: "master", title: "First look", state: "ready", landed: true },
  ], "merged branches are not offered twice");

  await assert.rejects(startTryBuild({ ...start, ref: "--upload-pack=x" }), { code: "BAD_REF" });
  await assert.rejects(startTryBuild({ ...start, ref: "gone" }), { status: 404 });
  const first = await startTryBuild(start);
  assert.equal(first.state, "building");
  assert.equal((await startTryBuild(start)).done, undefined, "a double press starts one build");
  assert.equal((await listTryOptions(scope))[0].state, "building");
  await first.done;
  const [running] = await listTryOptions(scope);
  assert.equal(running.state, "running");
  assert.equal(running.behind, undefined);

  const url = listPreviews(project, { home })[0].url;
  const plain = await fetch(url), framed = await fetch(url, { headers: { "sec-fetch-dest": "iframe", origin: "null" } });
  assert.doesNotMatch(await plain.text(), /vsTry/, "a build opened by itself is served as built");
  assert.equal(plain.headers.get("access-control-allow-origin"), null);
  assert.equal(framed.headers.get("access-control-allow-origin"), "null");
  assert.equal(framed.headers.get("x-frame-options"), null);
  assert.match(framed.headers.get("content-security-policy"), /^frame-ancestors http:\/\/127\.0\.0\.1:\*/);
  assert.match(await framed.text(), /<head><script>.*vsTry/s);

  const seen = git(repoRoot, "rev-parse", "HEAD");
  const hit = await addHit({ project, ref: "slower-roach", sha: seen, text: "too fast", meta: { reportId: "idea-7" }, home });
  git(repoRoot, "commit", "-q", "--allow-empty", "-m", "fix: wind-up");
  const fix = git(repoRoot, "rev-parse", "HEAD");
  assert.deepEqual((await listTryOptions(scope))[0].nextFixes, [], "a newer commit alone fixes nothing");
  await resolveHit({ project, id: hit.id, resolvedSha: fix, home, log: () => {} });
  const [behind] = await listTryOptions(scope);
  assert.deepEqual([behind.behind, behind.nextFixes, behind.versionId], [1, ["idea-7"], running.versionId]);
  const blocking = [];
  for (const name of ["execFileSync", "spawnSync"]) {
    const real = childProcess[name];
    t.mock.method(childProcess, name, (cmd, args, ...rest) => { if (cmd === "git") blocking.push(args[0]); return real(cmd, args, ...rest); });
  }
  syncBuiltinESMExports();
  try {
    assert.deepEqual((await listTryOptions(scope))[0], behind);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(blocking, [], "asking again with nothing new runs no git on the server's own thread");
  assert.deepEqual(fixedCards(project, seen, repoRoot, { home }), [], "the build it was seen on does not have the fix");

  writeFileSync(resolveTeamsFilePath(base), JSON.stringify({ teams: [{ id: project, name: "Demo", paths: [repoRoot], lanes: [] }] }));
  const digest = async () => (await buildReturnDigest({ project, portfolio: true, rootDir: base, homeDir: home, backend: { listAgents: async () => [] } })).projects[0].playable;
  const [before] = await digest();
  assert.deepEqual([before.label, before.href, before.fixes, before.branch], ["Slower roach", url, [], "slower-roach"]);

  await (await startTryBuild({ ...start, refresh: true })).done;
  const [after] = (await digest()).filter(item => item.href);
  assert.deepEqual([after.label, after.fixes], ["Wind-up", ["idea-7"]]);
  assert.notEqual(after.versionId, before.versionId);

  assert.equal(await reopenCardHits(project, "idea-7", { home }), 1);
  assert.deepEqual(fixedCards(project, fix, repoRoot, { home }), [], "a fix that is still off no longer counts");
  assert.deepEqual(listHits(project, { home }).map(item => [item.status, item.sha]), [["open", fix]]);

  await stopPreview({ project, ref: "slower-roach", repoRoot, root, home });
  assert.equal((await digest()).some(item => item.href), false, "a stopped build is not offered as playable");

  t.mock.method(console, "warn", () => {});
  await (await startTryBuild({ ...start, ref: "master", build: async () => {} })).done;
  const failed = (await listTryOptions(scope)).find(item => item.ref === "master");
  assert.deepEqual([failed.state, failed.error], ["failed", "It did not build as a web page."]);
});

test("a build is named by what its last commit did", () => {
  assert.equal(plainSubject("Merge hub-x: coming work on top (@vibesquad hub-x)"), "Coming work on top");
  assert.equal(plainSubject("WIP fix(try)!: hold still"), "Hold still");
  assert.equal(plainSubject("(@a b)"), null);
});
