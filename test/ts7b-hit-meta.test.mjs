import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import {
  getPreviewBuildHook,
  isOurPreview,
  listPreviews,
  previewStatus,
  registerPreviewBuildHook,
  startPreview,
  stopPreview,
  unregisterPreviewBuildHook,
} from "../server/branch-preview.mjs";
import {
  HitError,
  addHit,
  listHits,
  onHitResolved,
  resolveHit,
  sanitizeHitMeta,
  verifyHit,
} from "../server/preview-hits.mjs";

const tmp = process.env.VS_TEST_TMPDIR || join(process.env.HOME, ".cache", "vs-test-tmp", "ts7b");
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" }).trim();
const commit = (repo, file, body, msg) => {
  writeFileSync(join(repo, file), body);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", msg);
  return git(repo, "rev-parse", "HEAD");
};

function fixture(t) {
  mkdirSync(tmp, { recursive: true });
  const base = mkdtempSync(join(tmp, "ts7b-"));
  const repo = join(base, "repo"), root = join(base, "scratch"), home = join(base, "home");
  for (const d of [repo, root, home]) mkdirSync(d);
  git(repo, "init", "-q", "-b", "master");
  writeFileSync(join(repo, "check.mjs"), "import {existsSync} from 'node:fs'; process.exit(existsSync('fixed.txt') ? 0 : 1);\n");
  commit(repo, "a.txt", "1", "one");
  git(repo, "checkout", "-q", "-b", "feat/meta");
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.reverse()) { try { await fn(); } catch {} }
    for (const proj of ["demo", "webgame"]) {
      for (const p of listPreviews(proj, { home })) {
        try { await stopPreview({ project: proj, ref: p.ref, repoRoot: repo, root, home }); } catch {
          if (isOurPreview(p)) { try { process.kill(p.pid, "SIGTERM"); } catch {} }
        }
      }
    }
    rmSync(base, { recursive: true, force: true });
  });
  return { base, repo, root, home, opts: { homeDir: home }, cleanup: (fn) => cleanups.push(fn) };
}

function readLogLines(home, project) {
  const file = join(home, "teams", project, "log.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

test("TS7b #1: hit meta accepts all documented fields, persists, and returns via listHits", async (t) => {
  const f = fixture(t);
  const fullMeta = {
    origin: "tester-report",
    reportId: "idea-42",
    versionId: "pv_abc12345",
    buildId: "b-2026.12",
    target: "web",
    scene: "res://scenes/hub.tscn",
    recentActions: ["jump@1", "open_door@2"],
    screenshotRef: "inbox:idea-42",
    intent: "apply",
    bucket: "change",
    bookmark: { scene: "res://scenes/hub.tscn", encounterId: "enc_door_1" },
    commitmentId: "cmt_99",
  };
  const h = await addHit({ project: "demo", ref: "feat/meta", sha: "ABCDEF0123", text: "door sticks", meta: fullMeta, home: f.home });
  assert.deepEqual(h.meta, fullMeta);
  const listed = listHits("demo", { ref: "feat/meta", home: f.home });
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0].meta, fullMeta);
});

test("TS7b #1: loose validation drops bad/unknown fields and enforces size caps without rejecting", async (t) => {
  const f = fixture(t);
  const dirty = {
    origin: "x".repeat(300),
    reportId: 12345,
    versionId: "pv_ok12345",
    buildId: "has\0nul",
    target: "   ",
    scene: "s".repeat(900),
    recentActions: [...Array.from({ length: 25 }, (_, i) => `act_${i}_${"z".repeat(200)}`), 42, "", null, "bad\0act"],
    screenshotRef: "inbox:idea-1",
    intent: "INVALID_INTENT",
    bucket: "INVALID_BUCKET",
    bookmark: { scene: "hub", encounterId: 99, extra: "drop-me" },
    commitmentId: "cmt_1",
    unknownKey: "should-drop",
    nested: { a: 1 },
  };
  const h = await addHit({ project: "demo", ref: "feat/meta", sha: "deadbeef", text: "loose meta", meta: dirty, home: f.home });
  assert.equal(h.meta.origin.length, 128);
  assert.equal(h.meta.reportId, undefined);
  assert.equal(h.meta.versionId, "pv_ok12345");
  assert.equal(h.meta.buildId, undefined);
  assert.equal(h.meta.target, undefined);
  assert.equal(h.meta.scene.length, 512);
  assert.equal(h.meta.recentActions.length, 20);
  assert.equal(h.meta.recentActions[0].startsWith("act_5_"), true);
  assert.equal(h.meta.recentActions[0].length, 160);
  assert.equal(h.meta.screenshotRef, "inbox:idea-1");
  assert.equal(h.meta.intent, undefined);
  assert.equal(h.meta.bucket, undefined);
  assert.deepEqual(h.meta.bookmark, { scene: "hub" });
  assert.equal(h.meta.commitmentId, "cmt_1");
  assert.equal(h.meta.unknownKey, undefined);
  assert.equal(h.meta.nested, undefined);

  // Non-object or all-invalid meta never throws and leaves meta omitted
  for (const bad of [null, undefined, "str", 42, ["a"], { unknown: 1, intent: "nope", bookmark: { encounterId: "only" } }]) {
    assert.equal(sanitizeHitMeta(bad), null);
  }
  const plain = await addHit({ project: "demo", ref: "feat/meta", sha: "deadbeef", text: "no meta", meta: { unknown: 1 }, home: f.home });
  assert.equal(Object.hasOwn(plain, "meta"), false);
});

test("TS7b #2: verifyHit emits vs log line + callbacks once on open -> resolved flip", async (t) => {
  const f = fixture(t);
  const sha = git(f.repo, "rev-parse", "HEAD");
  const h = await addHit({
    project: "demo", ref: "feat/meta", sha, text: "breaks", repro: ["node", "check.mjs"],
    meta: { origin: "tester-report", reportId: "idea-77" }, home: f.home,
  });

  const globalEvents = [];
  const unsub = onHitResolved((ev) => globalEvents.push(ev));
  const throwingUnsub = onHitResolved(() => { throw new Error("boom listener"); });
  t.after(() => { unsub(); throwingUnsub(); });

  const callEvents = [];
  // Still failing -> no flip, no log, no callback
  const still = await verifyHit({
    project: "demo", id: h.id, repoRoot: f.repo, root: f.root, home: f.home,
    onResolved: (ev) => callEvents.push(ev),
  });
  assert.equal(still.status, "open");
  assert.equal(globalEvents.length, 0);
  assert.equal(callEvents.length, 0);
  assert.equal(readLogLines(f.home, "demo").length, 0);

  // Land fix -> flips open -> resolved
  const fixSha = commit(f.repo, "fixed.txt", "ok", "fix it");
  const resolved = await verifyHit({
    project: "demo", id: h.id, repoRoot: f.repo, root: f.root, home: f.home,
    lane: "bug-lane",
    onResolved: (ev) => callEvents.push(ev),
  });
  assert.equal(resolved.status, "resolved");
  assert.equal(resolved.resolvedSha, fixSha);
  assert.equal(globalEvents.length, 1);
  assert.equal(callEvents.length, 1);
  assert.deepEqual(
    { id: callEvents[0].id, resolvedSha: callEvents[0].resolvedSha, ref: callEvents[0].ref },
    { id: h.id, resolvedSha: fixSha, ref: "feat/meta" },
  );
  assert.equal(callEvents[0].meta.reportId, "idea-77");

  const logs = readLogLines(f.home, "demo");
  assert.equal(logs.length, 1);
  assert.equal(logs[0].lane, "bug-lane");
  assert.match(logs[0].text, new RegExp(`hit-resolved id=${h.id} resolvedSha=${fixSha} ref=feat/meta reportId=idea-77`));
  assert.deepEqual(logs[0].refs, [h.id, "idea-77"]);

  // Re-verifying an already-resolved hit does NOT emit a duplicate event
  await verifyHit({
    project: "demo", id: h.id, repoRoot: f.repo, root: f.root, home: f.home,
    onResolved: (ev) => callEvents.push(ev),
  });
  assert.equal(globalEvents.length, 1);
  assert.equal(callEvents.length, 1);
  assert.equal(readLogLines(f.home, "demo").length, 1);
});

test("TS7b #3: resolveHit resolves non-repro hits with explicit hex fix SHA, emits event, updates badge", async (t) => {
  const f = fixture(t);
  const pinSha = git(f.repo, "rev-parse", "HEAD");
  const fakeBuild = async (cwd) => { mkdirSync(join(cwd, "dist"), { recursive: true }); writeFileSync(join(cwd, "dist", "index.html"), "<h1>p</h1>"); };
  const p = await startPreview({ project: "demo", ref: "feat/meta", repoRoot: f.repo, root: f.root, home: f.home, build: fakeBuild, registerOpts: f.opts });
  f.cleanup(() => stopPreview({ project: "demo", ref: "feat/meta", repoRoot: f.repo, root: f.root, home: f.home }));

  const hit = await addHit({
    project: "demo", ref: "feat/meta", sha: pinSha, text: "riff note without repro", repro: null,
    meta: { origin: "tester-report", reportId: "idea-88", intent: "note", bucket: "change" }, home: f.home,
  });

  // Invalid SHAs and unknown ids are refused
  for (const badSha of ["", "HEAD", "main", "abc123", "zzzzzzz", null, 1234567]) {
    await assert.rejects(resolveHit({ project: "demo", id: hit.id, resolvedSha: badSha, home: f.home }), { code: "BAD_SHA" });
  }
  await assert.rejects(resolveHit({ project: "demo", id: "hit_missing", resolvedSha: "abcdef0", home: f.home }), { code: "NO_HIT" });

  const fixSha = commit(f.repo, "riff-fix.txt", "better", "fix riff");
  const events = [];
  const unsub = onHitResolved((ev) => events.push(ev));
  t.after(unsub);

  const res = await resolveHit({ project: "demo", id: hit.id, resolvedSha: fixSha.toUpperCase(), home: f.home });
  assert.equal(res.status, "resolved");
  assert.equal(res.resolvedSha, fixSha.toLowerCase());
  assert.ok(res.resolvedAt);
  assert.equal(events.length, 1);
  assert.equal(events[0].id, hit.id);
  assert.equal(events[0].resolvedSha, fixSha.toLowerCase());
  assert.equal(events[0].ref, "feat/meta");
  assert.equal(readLogLines(f.home, "demo").length, 1);

  // Badge counts non-repro resolved hit since pin
  assert.equal(previewStatus({ project: "demo", ref: "feat/meta", home: f.home }).resolved, 1);

  // Idempotent repeat does not overwrite resolvedSha or re-emit
  const again = await resolveHit({ project: "demo", id: hit.id, resolvedSha: "1111111", home: f.home });
  assert.equal(again.resolvedSha, fixSha.toLowerCase());
  assert.equal(events.length, 1);
  assert.equal(readLogLines(f.home, "demo").length, 1);

  assert.ok(p.port);
});

test("TS7b #4: per-project build hook (registered fn, argv hook, custom distDir, containment)", async (t) => {
  const f = fixture(t);
  let seenCtx = null;
  const unreg = registerPreviewBuildHook("webgame", async (cwd, ctx) => {
    seenCtx = ctx;
    mkdirSync(join(cwd, "web-dist"), { recursive: true });
    writeFileSync(join(cwd, "web-dist", "index.html"), "<h1>webgame-custom</h1>");
    return { distDir: "web-dist" };
  });
  t.after(() => { unreg(); unregisterPreviewBuildHook("webgame"); });
  assert.ok(getPreviewBuildHook("webgame"));

  const p = await startPreview({ project: "webgame", ref: "feat/meta", repoRoot: f.repo, root: f.root, home: f.home, registerOpts: f.opts });
  f.cleanup(() => stopPreview({ project: "webgame", ref: "feat/meta", repoRoot: f.repo, root: f.root, home: f.home }));
  assert.equal(seenCtx.project, "webgame");
  assert.equal(seenCtx.ref, "feat/meta");
  const isWithin = (child, parent) => {
    const c = resolve(child);
    const dir = resolve(parent);
    return c === dir || c.startsWith(dir.endsWith(sep) ? dir : dir + sep);
  };
  assert.equal(seenCtx.env.HOME, seenCtx.buildHome);
  assert.notEqual(resolve(seenCtx.env.HOME), resolve(process.env.HOME));
  assert.equal(isWithin(seenCtx.env.HOME, p.scratch), false, "private build HOME must stay outside preview scratch checkout");
  assert.equal(isWithin(seenCtx.env.HOME, f.repo), false, "private build HOME must stay outside repo checkout");
  assert.equal(isWithin(seenCtx.env.HOME, join(f.home, "branch-previews", "webgame")), true, "private build HOME must live in the preview state dir");
  assert.equal(existsSync(seenCtx.env.HOME), false, "private build HOME must be removed after build");
  assert.equal(await (await fetch(p.url)).text(), "<h1>webgame-custom</h1>");

  // Declarative { argv, distDir } hook via per-call buildHooks overrides registered hook
  writeFileSync(join(f.repo, "build-web.mjs"), "import {mkdirSync,writeFileSync} from 'node:fs'; mkdirSync('out',{recursive:true}); writeFileSync('out/index.html','<h1>argv-hook</h1>');\n");
  commit(f.repo, "build-web.mjs", "import {mkdirSync,writeFileSync} from 'node:fs'; mkdirSync('out',{recursive:true}); writeFileSync('out/index.html','<h1>argv-hook</h1>');\n", "add build script");
  const p2 = await startPreview({
    project: "webgame", ref: "feat/meta", repoRoot: f.repo, root: f.root, home: f.home, refresh: true, registerOpts: f.opts,
    buildHooks: { webgame: { argv: [process.execPath, "build-web.mjs"], distDir: "out" } },
  });
  assert.equal(await (await fetch(p2.url)).text(), "<h1>argv-hook</h1>");

  // Escaping distDir (.. or symlink) is refused
  const outside = join(f.base, "outside-dist");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "index.html"), "<h1>leak</h1>");
  await assert.rejects(
    startPreview({
      project: "demo", ref: "feat/meta", repoRoot: f.repo, root: f.root, home: f.home, registerOpts: f.opts,
      build: async () => outside,
    }),
    { code: "UNSAFE_SCRATCH" },
  );
  await assert.rejects(
    startPreview({
      project: "demo", ref: "feat/meta", repoRoot: f.repo, root: f.root, home: f.home, registerOpts: f.opts,
      build: async (cwd) => { symlinkSync(outside, join(cwd, "sym-dist"), "dir"); return "sym-dist"; },
    }),
    { code: "UNSAFE_SCRATCH" },
  );

  // Invalid build hook rejected
  assert.throws(() => registerPreviewBuildHook("demo", { argv: [] }), { code: "BAD_BUILD_HOOK" });
  assert.throws(() => registerPreviewBuildHook("demo", "not-a-hook"), { code: "BAD_BUILD_HOOK" });
});
