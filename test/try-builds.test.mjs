import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listPreviews, plainSubject, startPreview, stopPreview } from "../server/branch-preview.mjs";
import { addHit, listHits, reopenCardHits, resolveHit } from "../server/preview-hits.mjs";
import { buildReturnDigest } from "../server/return-digest.mjs";
import { resolveTeamsFilePath } from "../server/teams-file.mjs";
import { fixedCards, listTryOptions, startTryBuild, stopTryBuild } from "../server/try-builds.mjs";
import { buildGodotWeb } from "../server/try-godot.mjs";
import { cancelActivePreviewBuild } from "../server/branch-preview.mjs";
import { pinFile } from "../server/preview-read.mjs";
import { ensureLocalToken, LOCAL_TOKEN_HEADER } from "../server/local-token.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { createServer } from "node:http";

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
  const titles = (await listTryOptions(scope)).map(({ ref, title, landed, behindBase }) => [ref, title, landed, behindBase]);
  assert.deepEqual(titles[0], ["origin/master", "Second page", true, undefined]);
  assert.deepEqual(titles[1], ["master", "First page", undefined, 1], "stale local mainline is shown with behindBase count");
  assert.equal(titles.length, 3, "origin/master, stale local master, and one deduplicated open-work row");
  assert.match(titles[2][1], /^Open work/);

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
      throw Object.assign(new Error("raw proc failure"), { code: "GODOT_DISK_CHECK_FAILED" });
    },
  })).done;
  const checkFailedBuild = (await listTryOptions(scope)).find(item => item.ref === "master");
  assert.deepEqual([checkFailedBuild.state, checkFailedBuild.error], ["failed", "The build was stopped because its disk-space check could not verify running processes."]);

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

test("stopTryBuild cancels an in-progress build (killing only its owned process group) and stops a running preview while keeping its pin", async t => {
  mkdirSync(tmp, { recursive: true });
  const base = mkdtempSync(join(tmp, "tb-stop-")), repoRoot = join(base, "repo"), root = join(base, "scratch"), home = join(base, "home"), project = "stop-demo";
  for (const dir of [repoRoot, root, home]) mkdirSync(dir);
  t.after(async () => {
    for (const preview of listPreviews(project, { home })) await stopPreview({ project, ref: preview.ref, repoRoot, root, home }).catch(() => {});
    rmSync(base, { recursive: true, force: true });
  });
  git(repoRoot, "init", "-q", "-b", "master");
  writeFileSync(join(repoRoot, "vite.config.ts"), "export default {};\n");
  git(repoRoot, "add", "vite.config.ts");
  git(repoRoot, "commit", "-q", "-m", "feat: base app");
  git(repoRoot, "checkout", "-q", "-b", "feature-stop");
  git(repoRoot, "commit", "-q", "--allow-empty", "-m", "feat: stoppable work");
  const scope = { project, repoRoot, home };

  // 1. Cancel an in-progress build: kills owned detached child group, leaves unrelated child alive, sets no failed state.
  const unrelatedChild = childProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: base, detached: true, stdio: "ignore" });
  t.after(() => { try { process.kill(-unrelatedChild.pid, "SIGKILL"); } catch {} });
  let buildChildPid = null;
  let signalAborted = false;
  let buildStarted;
  const startedPromise = new Promise(resolve => { buildStarted = resolve; });
  const slowBuild = async (cwd, ctx) => {
    const child = childProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd, detached: true, stdio: "ignore" });
    buildChildPid = child.pid;
    buildStarted();
    await new Promise(resolve => {
      const done = () => { signalAborted = true; resolve(); };
      if (ctx.signal.aborted) return done();
      ctx.signal.addEventListener("abort", done, { once: true });
      child.once("exit", resolve);
    });
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  };

  const started = await startTryBuild({ ...scope, root, ref: "feature-stop", build: slowBuild });
  assert.equal(started.state, "building");
  await startedPromise;
  const buildingOpt = (await listTryOptions(scope)).find(item => item.ref === "feature-stop");
  assert.equal(buildingOpt.state, "building");
  assert.ok(buildingOpt.startedAt && Number.isFinite(Date.parse(buildingOpt.startedAt)), "building option reports startedAt");

  assert.deepEqual(cancelActivePreviewBuild(project, "nonexistent"), { cancelled: false, killedGroups: 0 });
  const cancelRes = await stopTryBuild({ ...scope, root, ref: "feature-stop" });
  assert.equal(cancelRes.stopped, true);
  assert.equal(cancelRes.cancelled, true);
  assert.equal(cancelRes.killedGroups, 1, "should kill the build's owned detached process group");
  assert.equal(signalAborted, true, "build AbortSignal should fire");
  await started.done;

  // Unrelated child must still be alive.
  let unrelatedAlive = true;
  try { process.kill(unrelatedChild.pid, 0); } catch { unrelatedAlive = false; }
  assert.equal(unrelatedAlive, true, "cancelActivePreviewBuild must never kill unrelated child groups");
  if (buildChildPid) {
    // Wait briefly for kernel exit/reap (a SIGKILLed child can briefly appear as Z to kill(pid, 0)).
    const deadline = Date.now() + 1000;
    let buildChildRunning = true;
    while (Date.now() < deadline && buildChildRunning) {
      try {
        process.kill(buildChildPid, 0);
        const stat = execFileSync("ps", ["-p", String(buildChildPid), "-o", "stat="], { encoding: "utf8" }).trim();
        if (!stat || stat.startsWith("Z")) buildChildRunning = false;
        else await new Promise(resolve => setTimeout(resolve, 20));
      } catch { buildChildRunning = false; }
    }
    assert.equal(buildChildRunning, false, "cancelled build's process group must be stopped");
  }

  const afterCancel = (await listTryOptions(scope)).find(item => item.ref === "feature-stop");
  assert.equal(afterCancel.state, "ready", "cancelled build returns to ready, not failed");
  assert.equal(afterCancel.error, undefined);

  // 2. HTTP route checks: owner-only (403), bad ref (400), stops running preview keeping pin file.
  writeFileSync(resolveTeamsFilePath(base), JSON.stringify({ teams: [{ id: project, name: "Stop Demo", paths: [repoRoot], lanes: [] }] }));
  await (await startTryBuild({ ...scope, root, ref: "feature-stop", build })).done;
  const runningBefore = listPreviews(project, { home });
  assert.equal(runningBefore.length, 1);
  assert.equal(runningBefore[0].running, true);
  const pinFilePath = pinFile(project, "feature-stop", home);
  assert.equal(existsSync(pinFilePath), true, "pin file created");

  const mw = createVibesquadMiddleware(base, { homeDir: home, repoRoot, tryPreview: { root } });
  const srv = createServer((req, res) => mw(req, res, () => { res.statusCode = 404; res.end(); }));
  await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.address().port}/__vibesquad/try-builds`;

  const token = ensureLocalToken();
  const ownerHeaders = { "content-type": "application/json", [LOCAL_TOKEN_HEADER]: token };

  const nonOwner = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ project, ref: "feature-stop", stop: true }),
  });
  assert.equal(nonOwner.status, 403, "non-owner cannot stop previews");

  const badRef = await fetch(url, {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({ project, ref: "--upload-pack=x", stop: true }),
  });
  assert.equal(badRef.status, 400, "invalid ref rejected");

  const stopOk = await fetch(url, {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({ project, ref: "feature-stop", stop: true }),
  });
  assert.equal(stopOk.status, 200);
  const stopJson = await stopOk.json();
  assert.equal(stopJson.ok, true);
  assert.equal(stopJson.stopped, true);
  assert.equal(listPreviews(project, { home }).length, 0, "running record removed");
  assert.equal(existsSync(pinFilePath), true, "pin file preserved after stop");
});

test("listTryOptions search reaches past the newest 12 using literal substring matching only", async t => {
  mkdirSync(tmp, { recursive: true });
  const base = mkdtempSync(join(tmp, "tb-search-")), repoRoot = join(base, "repo"), root = join(base, "scratch"), home = join(base, "home"), project = "search-demo";
  for (const dir of [repoRoot, root, home]) mkdirSync(dir);
  t.after(async () => {
    for (const preview of listPreviews(project, { home })) await stopPreview({ project, ref: preview.ref, repoRoot, root, home }).catch(() => {});
    rmSync(base, { recursive: true, force: true });
  });
  let day = 1;
  const commit = message => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", message],
    { cwd: repoRoot, env: { ...process.env, GIT_COMMITTER_DATE: `2026-01-${String(day++).padStart(2, "0")}T00:00:00Z` } });
  git(repoRoot, "init", "-q", "-b", "master");
  writeFileSync(join(repoRoot, "vite.config.ts"), "export default {};\n");
  git(repoRoot, "add", "vite.config.ts");
  commit("feat: base app");

  for (let i = 1; i <= 15; i++) {
    git(repoRoot, "checkout", "-q", "-b", i === 1 ? "ancient-lantern-fix" : `recent-branch-${String(i).padStart(2, "0")}`, "master");
    commit(i === 1 ? "fix: lantern glow in cave" : `feat: recent change ${i}`);
  }
  const scope = { project, repoRoot, home };
  const defaultList = await listTryOptions(scope);
  assert.equal(defaultList.length, 13, "master + 12 newest branches by default");
  assert.equal(defaultList.some(item => item.ref === "ancient-lantern-fix"), false, "oldest branch hidden without search");

  // Search by ref and by title reaches past the 12 cap.
  const byRef = await listTryOptions({ ...scope, query: "lantern" });
  assert.deepEqual(byRef.map(item => item.ref), ["ancient-lantern-fix"]);
  assert.ok(Number.isFinite(Date.parse(byRef[0].updatedAt)), "updatedAt age present");
  assert.equal(byRef[0].state, "ready");

  const byTitle = await listTryOptions({ ...scope, query: "GLOW IN CAVE" });
  assert.deepEqual(byTitle.map(item => item.ref), ["ancient-lantern-fix"]);

  // Literal substring only: regex metacharacters and git-flag-like strings must match nothing literally, never error.
  assert.deepEqual(await listTryOptions({ ...scope, query: "--all" }), []);
  assert.deepEqual(await listTryOptions({ ...scope, query: ".*" }), []);
  assert.deepEqual(await listTryOptions({ ...scope, query: "recent-branch-[0-9]" }), []);

  // Build one and verify state=running shows up in search results.
  await (await startTryBuild({ ...scope, root, ref: "ancient-lantern-fix", build })).done;
  const builtSearch = await listTryOptions({ ...scope, query: "ancient-lantern" });
  assert.equal(builtSearch[0].state, "running");
  assert.ok(builtSearch[0].versionId);

  // Verify HTTP ?q= parameter forwards literal query.
  writeFileSync(resolveTeamsFilePath(base), JSON.stringify({ teams: [{ id: project, name: "Search Demo", paths: [repoRoot], lanes: [] }] }));
  const mw = createVibesquadMiddleware(base, { homeDir: home, repoRoot, tryPreview: { root } });
  const srv = createServer((req, res) => mw(req, res, () => { res.statusCode = 404; res.end(); }));
  await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => srv.close());
  const token = ensureLocalToken();
  const resp = await fetch(`http://127.0.0.1:${srv.address().port}/__vibesquad/try-builds?project=${project}&q=lantern`, {
    headers: { [LOCAL_TOKEN_HEADER]: token },
  });
  assert.equal(resp.status, 200);
  const json = await resp.json();
  assert.deepEqual(json.options.map(item => item.ref), ["ancient-lantern-fix"]);
});

test("stopTryBuild cancels a real bwrap Godot build without signaling parent pgrp or leaving scratch", async t => {
  mkdirSync(tmp, { recursive: true });
  const base = mkdtempSync(join(tmp, "tb-bwrap-cancel-"));
  const repoRoot = join(base, "repo");
  const root = join(base, "scratch");
  const home = join(base, "home");
  const binDir = join(base, "bin");
  const tplRoot = join(base, "templates");
  const project = "bwrap-cancel-demo";
  for (const dir of [repoRoot, root, home, binDir, join(tplRoot, "4.8.dev7")]) mkdirSync(dir, { recursive: true });
  t.after(async () => {
    for (const preview of listPreviews(project, { home })) await stopPreview({ project, ref: preview.ref, repoRoot, root, home }).catch(() => {});
    rmSync(base, { recursive: true, force: true });
  });

  writeFileSync(join(tplRoot, "4.8.dev7", "web_nothreads_release.zip"), "PK-fake-release");
  writeFileSync(join(tplRoot, "4.8.dev7", "web_nothreads_debug.zip"), "PK-fake-debug");
  const enginePath = join(binDir, "Godot_v4.8-dev7_linux.x86_64");
  const readyFile = join(repoRoot, "marker");
  // Stub engine writes a marker file inside the sandboxed checkout and sleeps (simulating long import/export).
  // Also spawns a detached grandchild inside the bwrap PID namespace.
  writeFileSync(enginePath, `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");
if (process.argv.includes("--version")) { console.log("4.8.dev7.official"); process.exit(0); }
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
gc.unref();
fs.writeFileSync("bwrap-started", String(process.pid));
setInterval(() => {}, 1000);
`);
  chmodSync(enginePath, 0o755);

  git(repoRoot, "init", "-q", "-b", "master");
  writeFileSync(join(repoRoot, "project.godot"), '[application]\nconfig/name="Demo"\nconfig/features=PackedStringArray("4.8")\n');
  git(repoRoot, "add", "project.godot");
  git(repoRoot, "commit", "-q", "-m", "feat: godot init");
  git(repoRoot, "checkout", "-q", "-b", "slow-export");
  git(repoRoot, "commit", "-q", "--allow-empty", "-m", "feat: slow export");

  const scope = { project, repoRoot, home };
  let bwrapSpawned = false;
  const godotBuild = (cwd, ctx) => buildGodotWeb(cwd, ctx, {
    engineDirs: [binDir],
    templatesRoot: tplRoot,
    timeoutMs: 30_000,
  });

  const started = await startTryBuild({ ...scope, root, ref: "slow-export", build: godotBuild });
  assert.equal(started.state, "building");

  // Wait until the stub Godot engine process is actually running inside bwrap for this scratch root.
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !bwrapSpawned) {
    try {
      const bwrapPids = new Set();
      const childrenByParent = new Map();
      for (const name of readdirSync("/proc")) {
        if (!/^\d+$/.test(name)) continue;
        const pid = Number(name);
        try {
          const stat = readFileSync(`/proc/${name}/stat`, "utf8");
          const close = stat.lastIndexOf(")");
          const ppid = Number(stat.slice(close + 2).trim().split(/\s+/)[1]);
          let list = childrenByParent.get(ppid);
          if (!list) { list = []; childrenByParent.set(ppid, list); }
          list.push(pid);
          const cmd = readFileSync(`/proc/${name}/cmdline`, "utf8");
          if (cmd.includes("bwrap") && cmd.includes(root)) bwrapPids.add(pid);
        } catch {}
      }
      const queue = [...bwrapPids];
      const visited = new Set();
      while (queue.length > 0 && !bwrapSpawned) {
        const pid = queue.shift();
        if (visited.has(pid)) continue;
        visited.add(pid);
        if (!bwrapPids.has(pid)) {
          try {
            const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8");
            if (cmd.includes("/opt/godot/engine")) bwrapSpawned = true;
          } catch {}
        }
        for (const kid of childrenByParent.get(pid) ?? []) queue.push(kid);
      }
    } catch {}
    if (!bwrapSpawned) await new Promise(r => setTimeout(r, 40));
  }
  assert.equal(bwrapSpawned, true, "stub Godot engine should have started inside bwrap");
  assert.equal(existsSync(readyFile), false);

  const cancelRes = await stopTryBuild({ ...scope, root, ref: "slow-export" });
  assert.equal(cancelRes.stopped, true);
  assert.equal(cancelRes.cancelled, true);
  // bwrap is NOT detached (shares parent pgrp), so findOwnedBuildGroups must NOT signal any group (never signal ourselves!).
  assert.equal(cancelRes.killedGroups, 0, "must not signal non-detached bwrap/parent process group");
  await started.done;

  // Verify no preview record or half-made scratch build remains.
  assert.equal(listPreviews(project, { home }).length, 0, "no preview record after cancelled bwrap build");
  const leftoverWorktrees = existsSync(root)
    ? readdirSync(root, { recursive: true }).filter(e => String(e).endsWith("bwrap-started"))
    : [];
  assert.deepEqual(leftoverWorktrees, [], "scratch worktree cleaned after cancelled bwrap build");

  // Verify no bwrap/stub process holding this scratch path remains alive.
  const survivors = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cmd = readFileSync(`/proc/${name}/cmdline`, "utf8");
      if (cmd.includes(root) && Number(name) !== process.pid) survivors.push(name);
    } catch {}
  }
  assert.deepEqual(survivors, [], "no bwrap or Godot process should remain after cancel");

  const afterCancel = (await listTryOptions(scope)).find(item => item.ref === "slow-export");
  assert.equal(afterCancel.state, "ready", "GODOT_BUILD_CANCELLED leaves branch ready, not failed");
  assert.equal(afterCancel.error, undefined);
});

test("behind local main lists origin/main first with behindBase count using existing refs only", async t => {
  mkdirSync(tmp, { recursive: true });
  const base = mkdtempSync(join(tmp, "tb-behind-main-"));
  const repoRoot = join(base, "repo");
  const home = join(base, "home");
  const project = "behind-main-demo";
  for (const dir of [repoRoot, home]) mkdirSync(dir, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const commitAt = (message, iso) => execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", message],
    { cwd: repoRoot, env: { ...process.env, GIT_COMMITTER_DATE: iso, GIT_AUTHOR_DATE: iso } },
  );

  git(repoRoot, "init", "-q", "-b", "main");
  writeFileSync(join(repoRoot, "vite.config.js"), "export default {};\n");
  git(repoRoot, "add", "vite.config.js");
  commitAt("feat: old local base", "2026-12-01T12:00:00Z");
  const localMainSha = git(repoRoot, "rev-parse", "main");

  // Advance origin/main by 3 commits while leaving local main pointing at the old commit.
  commitAt("feat: upstream one", "2026-12-10T12:00:00Z");
  commitAt("feat: upstream two", "2026-12-15T12:00:00Z");
  commitAt("feat: upstream newest", "2026-12-25T07:00:00Z");
  git(repoRoot, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(repoRoot, "update-ref", "refs/heads/main", localMainSha);

  // Add a broken remote URL to prove listTryOptions never runs git fetch.
  git(repoRoot, "remote", "add", "origin", "file:///nonexistent-remote-must-not-fetch");

  const options = await listTryOptions({ project, repoRoot, home });
  assert.equal(options.length, 2, "origin/main newest + stale local main");
  assert.equal(options[0].ref, "origin/main");
  assert.equal(options[0].landed, true);
  assert.equal(options[0].behindBase, undefined);
  assert.equal(options[0].updatedAt, "2026-12-25T07:00:00Z");

  assert.equal(options[1].ref, "main");
  assert.equal(options[1].landed, undefined);
  assert.equal(options[1].behindBase, 3);
  assert.equal(options[1].updatedAt, "2026-12-01T12:00:00Z");

  // When local main catches up to origin/main, only one landed row is returned.
  git(repoRoot, "update-ref", "refs/heads/main", "refs/remotes/origin/main");
  const caughtUp = await listTryOptions({ project, repoRoot, home });
  assert.equal(caughtUp.length, 1, "no duplicate row once local main matches origin/main");
  assert.equal(caughtUp[0].landed, true);
  assert.equal(caughtUp[0].behindBase, undefined);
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

test("startTryBuild stopped right as build completes refuses to publish preview state or pin", async t => {
  mkdirSync(tmp, { recursive: true });
  const base = mkdtempSync(join(tmp, "tb-race-"));
  const repoRoot = join(base, "repo");
  const root = join(base, "scratch");
  const home = join(base, "home");
  const project = "race-demo";
  for (const dir of [repoRoot, root, home]) mkdirSync(dir);
  t.after(async () => {
    for (const preview of listPreviews(project, { home })) await stopPreview({ project, ref: preview.ref, repoRoot, root, home }).catch(() => {});
    rmSync(base, { recursive: true, force: true });
  });
  git(repoRoot, "init", "-q", "-b", "master");
  writeFileSync(join(repoRoot, "vite.config.ts"), "export default {};\n");
  git(repoRoot, "add", "vite.config.ts");
  git(repoRoot, "commit", "-q", "-m", "feat: race base");
  const scope = { project, repoRoot, home };

  // Build hook returns normally, cancelling right after writing dist/index.html so the post-build
  // publish checkpoints (waitReady / pin / version registration / stateFile) must observe the stop.
  let enteredBuild;
  const entered = new Promise(resolve => { enteredBuild = resolve; });
  const cancelAtPublishBuild = async (cwd) => {
    mkdirSync(join(cwd, "dist"), { recursive: true });
    writeFileSync(join(cwd, "dist", "index.html"), "<!doctype html><head></head><h1>race</h1>");
    enteredBuild();
    await new Promise(resolve => setTimeout(resolve, 40));
  };

  const started = await startTryBuild({ ...scope, root, ref: "master", build: cancelAtPublishBuild });
  await entered;
  const stopRes = await stopTryBuild({ ...scope, root, ref: "master" });
  assert.equal(stopRes.cancelled, true);
  await started.done;

  assert.equal(listPreviews(project, { home }).length, 0, "stopped preview must not be published");
  assert.equal(existsSync(pinFile(project, "master", home)), false, "stopped preview must not leave a pin file");
  const opts = await listTryOptions(scope);
  assert.equal(opts[0]?.state, "ready", "stopped build returns cleanly to ready");
});

test("bug790 item 14: failed rev-list reports unknown instead of 0 behind", async t => {
  const { revListCount } = await import("../server/try-builds.mjs");
  assert.equal(await revListCount("/unused", "a..b", async () => { throw new Error("git failed"); }), null);
  assert.equal(await revListCount("/unused", "a..b", async () => "not-a-number"), null);
  assert.equal(await revListCount("/unused", "a..b", async () => "3\n"), 3);

  mkdirSync(tmp, { recursive: true });
  const base = mkdtempSync(join(tmp, "tb-revfail-")), repoRoot = join(base, "repo"), root = join(base, "scratch"), home = join(base, "home"), project = "revfail";
  for (const dir of [repoRoot, root, home]) mkdirSync(dir);
  t.after(async () => {
    for (const preview of listPreviews(project, { home })) await stopPreview({ project, ref: preview.ref, repoRoot, root, home }).catch(() => {});
    rmSync(base, { recursive: true, force: true });
  });
  git(repoRoot, "init", "-q", "-b", "master");
  writeFileSync(join(repoRoot, "vite.config.ts"), "export default {};\n");
  git(repoRoot, "add", "vite.config.ts");
  git(repoRoot, "commit", "-q", "-m", "feat: base");
  const scope = { project, repoRoot, home };
  await (await startTryBuild({ ...scope, root, build, ref: "master" })).done;
  // Point pinnedSha in the preview state file at a commit that does not exist so git rev-list fails.
  const { stateFile } = await import("../server/preview-read.mjs");
  const sf = stateFile(project, "master", home);
  const rec = JSON.parse(readFileSync(sf, "utf8"));
  rec.pinnedSha = "deadbeef".repeat(5);
  writeFileSync(sf, JSON.stringify(rec));
  const [running] = await listTryOptions(scope);
  assert.equal(running.state, "running");
  assert.equal(running.behind, undefined, "failed rev-list must not report a numeric behind count");
  assert.equal(running.behindUnknown, true, "failed rev-list must report behindUnknown: true");
});
