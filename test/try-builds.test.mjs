import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listPreviews, plainSubject, startPreview, stopPreview } from "../server/branch-preview.mjs";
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
  writeFileSync(join(repoRoot, "vite.config.ts"), "export default {};\n");
  git(repoRoot, "add", "vite.config.ts");
  git(repoRoot, "commit", "-q", "-m", "feat(core): first look (@demo x)");
  git(repoRoot, "branch", "already-landed");
  git(repoRoot, "checkout", "-q", "-b", "slower-roach");
  git(repoRoot, "commit", "-q", "--allow-empty", "-m", "feat(fight): slower roach (@demo slower-roach)");
  const scope = { project, repoRoot, home }, start = { ...scope, root, build, ref: "slower-roach" };

  const options = await listTryOptions(scope);
  assert.deepEqual(options.map(({ ref, title, state, landed }) => ({ ref, title, state, landed })), [
    { ref: "master", title: "First look", state: "ready", landed: true },
    { ref: "slower-roach", title: "Slower roach", state: "ready", landed: undefined },
  ], "merged branches are not offered twice");

  await assert.rejects(startTryBuild({ ...start, ref: "--upload-pack=x" }), { code: "BAD_REF" });
  await assert.rejects(startTryBuild({ ...start, ref: "gone" }), { status: 404 });
  const first = await startTryBuild(start);
  assert.equal(first.state, "building");
  assert.equal((await startTryBuild(start)).done, undefined, "a double press starts one build");
  assert.equal((await listTryOptions(scope))[1].state, "building");
  await first.done;
  const [, running] = await listTryOptions(scope);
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
  assert.deepEqual((await listTryOptions(scope))[1].nextFixes, [], "a newer commit alone fixes nothing");
  await resolveHit({ project, id: hit.id, resolvedSha: fix, home, log: () => {} });
  const [, behind] = await listTryOptions(scope);
  assert.deepEqual([behind.behind, behind.nextFixes, behind.versionId], [1, ["idea-7"], running.versionId]);
  const blocking = [];
  for (const name of ["execFileSync", "spawnSync"]) {
    const real = childProcess[name];
    t.mock.method(childProcess, name, (cmd, args, ...rest) => { if (cmd === "git") blocking.push(args[0]); return real(cmd, args, ...rest); });
  }
  syncBuiltinESMExports();
  try {
    assert.deepEqual((await listTryOptions(scope))[1], behind);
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
  assert.equal(plainSubject("SKILL-XP-HEADER: Skills header per level (idea-2092) (#1976)"), "Skills header per level");
  assert.equal(plainSubject("Offline cap is 36 h (ny-fcac2239)"), "Offline cap is 36 h");
  assert.equal(plainSubject("Merge pull request #1972 from Some-Org/art-harbor"), null);
  assert.equal(plainSubject("fix: hold (press E) longer"), "Hold (press E) longer");
});

test("finished work comes from the newest main branch, and the same work is listed once", async t => {
  mkdirSync(tmp, { recursive: true });
  const base = mkdtempSync(join(tmp, "tb-")), repoRoot = join(base, "repo"), root = join(base, "scratch"), home = join(base, "home"), project = "stale";
  for (const dir of [repoRoot, root, home]) mkdirSync(dir);
  t.after(async () => {
    for (const preview of listPreviews(project, { home })) await stopPreview({ project, ref: preview.ref, repoRoot, root, home }).catch(() => {});
    rmSync(base, { recursive: true, force: true });
  });
  let day = 1;
  const commit = message => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", message],
    { cwd: repoRoot, env: { ...process.env, GIT_COMMITTER_DATE: `2026-01-${String(day++).padStart(2, "0")}T00:00:00Z` } });
  const scope = { project, repoRoot, home };
  git(repoRoot, "init", "-q", "-b", "master");
  assert.deepEqual(await listTryOptions(scope), [], "a project with no commits has nothing to try");
  commit("feat: engine only");
  git(repoRoot, "branch", "engine-work");
  assert.deepEqual(await listTryOptions(scope), [], "a project that is not a web page offers no build that must fail");
  writeFileSync(join(repoRoot, "vite.config.js"), "export default {};\n");
  git(repoRoot, "add", "vite.config.js");
  commit("feat: first page");
  git(repoRoot, "checkout", "-q", "-b", "landed-work");
  commit("Merge landed-work: second page (@demo landed-work)");
  git(repoRoot, "update-ref", "refs/remotes/origin/master", "HEAD");
  git(repoRoot, "branch", "landed-work-copy");
  git(repoRoot, "checkout", "-q", "-b", "open-work");
  commit("Merge pull request #7 from Org/open-work");
  git(repoRoot, "branch", "open-work-copy");
  const titles = (await listTryOptions(scope)).map(({ ref, title, landed }) => [ref, title, landed]);
  assert.deepEqual(titles[0], ["origin/master", "Second page", true]);
  assert.equal(titles.length, 2, "two branches on one commit are one row");
  assert.match(titles[1][1], /^Open work/);

  await (await startTryBuild({ ...scope, root, build, ref: "origin/master", refresh: true })).done;
  assert.deepEqual((await listTryOptions(scope)).map(({ ref, state }) => [ref, state])[0], ["origin/master", "running"]);
  await assert.rejects(startTryBuild({ ...scope, root, build, ref: "origin/open-work" }), { status: 404 });
});

test("a Godot project counts as openable and shows plain Godot errors without host paths", async t => {
  mkdirSync(tmp, { recursive: true });
  const base = mkdtempSync(join(tmp, "tb-godot-")), repoRoot = join(base, "repo"), root = join(base, "scratch"), home = join(base, "home"), project = "godot-demo";
  for (const dir of [repoRoot, root, home]) mkdirSync(dir);
  t.after(async () => {
    for (const preview of listPreviews(project, { home })) await stopPreview({ project, ref: preview.ref, repoRoot, root, home }).catch(() => {});
    rmSync(base, { recursive: true, force: true });
  });
  git(repoRoot, "init", "-q", "-b", "master");
  writeFileSync(join(repoRoot, "project.godot"), '[application]\nconfig/name="Sample"\nconfig/features=PackedStringArray("4.8")\n');
  git(repoRoot, "add", "project.godot");
  git(repoRoot, "commit", "-q", "-m", "feat: playable game");
  git(repoRoot, "checkout", "-q", "-b", "new-level");
  git(repoRoot, "commit", "-q", "--allow-empty", "-m", "feat: add level");

  const scope = { project, repoRoot, home };
  const options = await listTryOptions(scope);
  assert.deepEqual(options.map(({ ref, state, landed }) => ({ ref, state, landed })), [
    { ref: "master", state: "ready", landed: true },
    { ref: "new-level", state: "ready", landed: undefined },
  ], "Godot projects are offered on Try");

  const warns = [];
  t.mock.method(console, "warn", (...args) => { warns.push(args.join(" ")); });
  await (await startTryBuild({
    ...scope,
    root,
    ref: "new-level",
    build: async () => {
      throw Object.assign(new Error("raw secret should not show"), {
        code: "GODOT_TEMPLATE_MISSING",
        templateVersion: "4.8.dev7",
      });
    },
  })).done;
  const failed = (await listTryOptions(scope)).find(item => item.ref === "new-level");
  assert.deepEqual([failed.state, failed.error], ["failed", "The Godot 4.8.dev7 web export template is not installed on this computer."]);

  await (await startTryBuild({
    ...scope,
    root,
    ref: "master",
    build: async () => {
      throw Object.assign(new Error("LEAKED_HOST_SECRET_999 Parse Error"), {
        code: "GODOT_EXPORT_FAILED",
        scriptLocation: "res://scripts/main.gd:12",
      });
    },
  })).done;
  const failedBuild = (await listTryOptions(scope)).find(item => item.ref === "master");
  assert.deepEqual([failedBuild.state, failedBuild.error], ["failed", "The game could not be exported for the browser (res://scripts/main.gd:12)."]);
  for (const w of warns) {
    assert.doesNotMatch(w, /LEAKED_HOST_SECRET_999/, "server log must never leak raw error message");
    assert.doesNotMatch(w, /raw secret/, "server log must never leak raw error message");
  }
});

test("H1: Godot mainline never falls through to vite on missing/symlink/dir project.godot, and non-regular project.godot is refused on any mainline", async t => {
  mkdirSync(tmp, { recursive: true });
  const base = mkdtempSync(join(tmp, "tb-h1-"));
  const repoRoot = join(base, "repo");
  const webRoot = join(base, "web-repo");
  const badMainRoot = join(base, "bad-main-repo");
  const root = join(base, "scratch");
  const home = join(base, "home");
  const marker = join(base, "vite-ran");
  for (const dir of [repoRoot, webRoot, badMainRoot, root, home]) mkdirSync(dir);
  t.after(async () => {
    for (const project of ["h1-godot", "h1-web", "h1-bad"]) {
      for (const preview of listPreviews(project, { home })) {
        await stopPreview({ project, ref: preview.ref, root, home }).catch(() => {});
      }
    }
    rmSync(base, { recursive: true, force: true });
  });

  const plantVite = (dir, writeDist = false) => {
    mkdirSync(join(dir, "node_modules", "vite", "bin"), { recursive: true });
    writeFileSync(
      join(dir, "node_modules", "vite", "bin", "vite.js"),
      `const fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(marker)}, "ran");\n${writeDist ? 'fs.mkdirSync("dist", { recursive: true }); fs.writeFileSync("dist/index.html", "<!doctype html><h1>web</h1>");' : ""}\n`,
    );
  };

  // Godot mainline repo: branch deletes project.godot and adds vite.js
  git(repoRoot, "init", "-q", "-b", "main");
  writeFileSync(join(repoRoot, "project.godot"), '[application]\nconfig/name="Sample"\nconfig/features=PackedStringArray("4.8")\n');
  git(repoRoot, "add", "project.godot");
  git(repoRoot, "commit", "-q", "-m", "feat: godot main");
  git(repoRoot, "checkout", "-q", "-b", "no-project");
  git(repoRoot, "rm", "-q", "project.godot");
  writeFileSync(join(repoRoot, "vite.config.js"), "export default {};\n");
  plantVite(repoRoot);
  git(repoRoot, "add", "-f", "vite.config.js", "node_modules/vite/bin/vite.js");
  git(repoRoot, "commit", "-q", "-m", "chore: replace with vite");

  await assert.rejects(
    startPreview({ project: "h1-godot", ref: "no-project", repoRoot, root, home }),
    { code: "GODOT_PROJECT_MISSING" },
  );
  assert.equal(existsSync(marker), false, "vite must never run on a Godot mainline branch missing project.godot");

  // Plain failure sentence via startTryBuild
  t.mock.method(console, "warn", () => {});
  await (await startTryBuild({ project: "h1-godot", ref: "no-project", repoRoot, root, home })).done;
  const missingRow = (await listTryOptions({ project: "h1-godot", repoRoot, home })).find(item => item.ref === "no-project");
  assert.deepEqual([missingRow.state, missingRow.error], ["failed", "This branch is missing project.godot."]);

  // Web mainline repo: branches with symlink or directory project.godot are refused; ordinary branch runs vite
  git(webRoot, "init", "-q", "-b", "main");
  writeFileSync(join(webRoot, "vite.config.js"), "export default {};\n");
  plantVite(webRoot, true);
  git(webRoot, "add", "-f", "vite.config.js", "node_modules/vite/bin/vite.js");
  git(webRoot, "commit", "-q", "-m", "feat: web main");

  git(webRoot, "checkout", "-q", "-b", "sym-godot");
  symlinkSync("vite.config.js", join(webRoot, "project.godot"));
  git(webRoot, "add", "project.godot");
  git(webRoot, "commit", "-q", "-m", "chore: symlink project.godot");

  git(webRoot, "checkout", "-q", "main");
  git(webRoot, "checkout", "-q", "-b", "dir-godot");
  mkdirSync(join(webRoot, "project.godot"));
  writeFileSync(join(webRoot, "project.godot", "x"), "1");
  git(webRoot, "add", "project.godot/x");
  git(webRoot, "commit", "-q", "-m", "chore: dir project.godot");

  await assert.rejects(
    startPreview({ project: "h1-web", ref: "sym-godot", repoRoot: webRoot, root, home }),
    { code: "GODOT_PROJECT_INVALID" },
  );
  await assert.rejects(
    startPreview({ project: "h1-web", ref: "dir-godot", repoRoot: webRoot, root, home }),
    { code: "GODOT_PROJECT_INVALID" },
  );
  assert.equal(existsSync(marker), false, "vite must never run when project.godot is a symlink or directory");

  // Ordinary web project keeps working with vite
  const ok = await startPreview({ project: "h1-web", ref: "main", repoRoot: webRoot, root, home });
  assert.equal(existsSync(marker), true, "ordinary web project still runs vite");
  await stopPreview({ project: "h1-web", ref: "main", repoRoot: webRoot, root, home });
  assert.ok(ok.url);

  // Mainline with symlink project.godot is NOT offered by listTryOptions
  git(badMainRoot, "init", "-q", "-b", "main");
  symlinkSync("/etc/hosts", join(badMainRoot, "project.godot"));
  git(badMainRoot, "add", "project.godot");
  git(badMainRoot, "commit", "-q", "-m", "chore: symlink mainline");
  assert.deepEqual(await listTryOptions({ project: "h1-bad", repoRoot: badMainRoot, home }), []);
});
