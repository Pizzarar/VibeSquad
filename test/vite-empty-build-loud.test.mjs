// Solid916: `await import("./restart-coord.mjs")` at the top of server/lead-handoff.mjs and server/watch-sets.mjs (both
// reached from vite.config.ts) made `vite build` exit 0 with no output and no dist/index.html. These tests pin:
// (1) an AST walk with vite's own parser can find a top-level await (the guard itself is tested);
// (2) ensureDist (scripts/ui-overlap/env.mjs) throws when a build exits 0 without writing dist/index.html;
// (3) sync-runtime's viteBuild and the `npm run build` sync path refuse the same empty build, even over an old index.html
//     (Solid922: the old index.html is removed before the build; no mtime compare, so same-mtime rewrites pass).
// Hermetic: temp dirs and fake builds only, no real vite.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAst } from "vite";
import { discardStage, makeStageDir, promoteStage } from "../server/build-dist.mjs";
import { EMPTY_BUILD_ERROR as ENV_EMPTY, ensureDist } from "../scripts/ui-overlap/env.mjs";
import { EMPTY_BUILD_ERROR as SYNC_EMPTY, distStatus, finishSync, runSync, syncRuntimeDir, viteBuild } from "../server/sync-runtime.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "vs-empty-build-")); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
/** Swap fs.renameSync (the live binding build-dist.mjs imports) for `fn`; returns the undo. */
function patchRename(fn) {
  const real = fs.renameSync;
  fs.renameSync = fn;
  syncBuiltinESMExports();
  return () => { fs.renameSync = real; syncBuiltinESMExports(); };
}
const put = (root, rel, text) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };

/** Top-level await expressions (and for-await loops) outside any function body, as "file:offset". */
const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
function topLevelAwaits(file) {
  const hits = [];
  const visit = (node) => {
    if (!node || typeof node.type !== "string" || FUNCTION_TYPES.has(node.type)) return;
    if (node.type === "AwaitExpression" || (node.type === "ForOfStatement" && node.await)) hits.push(`${file}:${node.start}`);
    for (const [k, v] of Object.entries(node)) {
      if (k === "type") continue;
      if (Array.isArray(v)) v.forEach(visit);
      else if (v && typeof v === "object") visit(v);
    }
  };
  visit(parseAst(readFileSync(file, "utf8")));
  return hits;
}

test("the AST walk does catch a top-level await (guards the guard)", () => {
  const d = tmp();
  put(d, "a.mjs", 'const x = await import("./b.mjs");\nasync function ok() { await 1; }\nconst f = async () => { await 2; };\nfor await (const y of x) {}\n');
  assert.equal(topLevelAwaits(join(d, "a.mjs")).length, 2);
});

test("ensureDist throws loudly when the build exits 0 without dist/index.html", async () => {
  const root = tmp();
  put(root, "src/App.tsx", "x");
  await assert.rejects(ensureDist({ repoRoot: root, override: null, build: async () => {} }), (e) => e.message.includes(ENV_EMPTY) && /is missing/.test(e.message));
});

test("Solid952 M2: the real ensureDist build path refuses a no-op vite build over an old dist/index.html and keeps the old dist", async () => {
  const root = tmp();
  put(root, "src/App.tsx", "x");
  put(root, "dist/index.html", "old");
  // A real stage-dir build whose vite does nothing: runViteBuild is not exported, so drive the same helpers it uses.
  const build = async (r) => { const stage = makeStageDir(r); try { promoteStage(r, stage); } finally { discardStage(stage); } };
  await assert.rejects(ensureDist({ repoRoot: root, override: null, build }), (e) => e.message.includes(ENV_EMPTY));
  assert.equal(readFileSync(join(root, "dist", "index.html"), "utf8"), "old", "a failed build leaves the old dist alone");
  assert.equal(existsSync(join(root, "dist", ".build-stamp")), false, "no stamp for a no-op build");
  assert.deepEqual(readdirSync(root).filter((n) => n.startsWith(".vs-dist-")), [], "no stage dir left behind");
});

/** Rewrite dist/index.html with new content but the exact mtime it had before (a coarse-timestamp filesystem). */
function rewriteSameMtime(root, text) {
  const file = join(root, "dist", "index.html");
  const SECS = 1_700_000_000; // whole seconds: exactly representable, so the rewrite can reuse it to the nanosecond
  utimesSync(file, SECS, SECS);
  const beforeNs = statSync(file, { bigint: true }).mtimeNs;
  return () => {
    put(root, "dist/index.html", text);
    utimesSync(file, SECS, SECS);
    assert.equal(statSync(file, { bigint: true }).mtimeNs, beforeNs, "precondition: identical mtimeNs");
  };
}

test("Solid922 L1: ensureDist accepts a real rebuild that keeps the identical mtimeNs", async () => {
  const root = tmp();
  put(root, "src/App.tsx", "x");
  put(root, "dist/index.html", "old");
  const rewrite = rewriteSameMtime(root, "new build");
  await ensureDist({ repoRoot: root, override: null, build: async () => rewrite() });
  assert.equal(readFileSync(join(root, "dist", "index.html"), "utf8"), "new build");
  assert.ok(existsSync(join(root, "dist", ".build-stamp")));
});

test("ensureDist passes when the build rewrites dist/index.html", async () => {
  const root = tmp();
  put(root, "src/App.tsx", "x");
  await ensureDist({ repoRoot: root, override: null, build: async () => put(root, "dist/index.html", "built") });
  assert.equal(readFileSync(join(root, "dist", "index.html"), "utf8"), "built");
});

/** The --outDir a fake vite was asked to build into (viteBuild always passes a build-specific stage dir). */
const outDirOf = (args) => args[args.indexOf("--outDir") + 1];

test("sync-runtime viteBuild refuses an exit-0 build without dist/index.html", () => {
  const root = tmp();
  const r = viteBuild(root, { exec: () => "", exists: () => true });
  assert.equal(r.ok, false);
  assert.ok(r.error.includes(SYNC_EMPTY), r.error);
  assert.match(r.error, /is missing/);
  assert.deepEqual(readdirSync(root).filter((n) => n.startsWith(".vs-dist-")), [], "stage dir cleaned up");
});

test("Solid952 M2: a no-op viteBuild is refused over an old dist/index.html, which is left untouched", () => {
  const root = tmp();
  put(root, "dist/index.html", "old build");
  const r = viteBuild(root, { exec: () => "", exists: () => true });
  assert.equal(r.ok, false);
  assert.match(r.error, /is missing/);
  assert.equal(readFileSync(join(root, "dist", "index.html"), "utf8"), "old build");
});

test("Solid952 M2: a concurrent writer creating dist/index.html mid-build cannot mask a no-op viteBuild", () => {
  const root = tmp();
  // The interleaving: another process (a second build, a test run) writes dist/index.html while ours does nothing.
  const r = viteBuild(root, { exists: () => true, exec: () => { put(root, "dist/index.html", "someone else's build"); return ""; } });
  assert.equal(r.ok, false, "our build wrote nothing, so it fails");
  assert.ok(r.error.includes(SYNC_EMPTY), r.error);
  // Same through runSync's build hook: never stamped as current.
  const dir = tmp();
  const g = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
  g("init", "-q", "--template=");
  put(dir, "src/App.tsx", "x");
  g("add", "-A");
  g("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "seed");
  const res = runSync({ repoRoot: dir, env: { LOCALAPPDATA: tmp(), VIBESQUAD_HOME: tmp(), VIBESQUAD_RUNTIME_DIR: join(tmp(), "runtime") },
    build: () => viteBuild(dir, { exists: () => true, exec: () => { put(dir, "dist/index.html", "racer"); return ""; } }), log: () => {} });
  assert.equal(res.synced, false);
  assert.ok(String(res.refused).includes(SYNC_EMPTY), JSON.stringify(res));
  assert.equal(existsSync(join(dir, "dist", ".vs-build.json")), false, "dist never stamped current");
  // ensureDist: same race, same refusal, no stamp.
  return ensureDist({ repoRoot: dir, override: null, build: async (r2) => { const st = makeStageDir(r2); try { put(r2, "dist/index.html", "racer"); promoteStage(r2, st); } finally { discardStage(st); } } })
    .then(() => assert.fail("must refuse"), (e) => { assert.ok(e.message.includes(ENV_EMPTY)); assert.equal(existsSync(join(dir, "dist", ".build-stamp")), false); });
});

test("Solid952 M2: an empty (0-byte) stage index.html is refused too", () => {
  const root = tmp();
  const r = viteBuild(root, { exists: () => true, exec: (_n, args) => { writeFileSync(join(outDirOf(args), "index.html"), ""); return ""; } });
  assert.equal(r.ok, false);
  assert.match(r.error, /is empty/);
});

test("Solid952 M2: a real viteBuild replaces dist with the stage and leaves no stage dir", () => {
  const root = tmp();
  put(root, "dist/index.html", "old build");
  put(root, "dist/stale.js", "old");
  assert.deepEqual(viteBuild(root, { exists: () => true, exec: (_n, args) => { writeFileSync(join(outDirOf(args), "index.html"), "new build"); return ""; } }), { ok: true });
  assert.equal(readFileSync(join(root, "dist", "index.html"), "utf8"), "new build");
  assert.equal(existsSync(join(root, "dist", "stale.js")), false, "dist is replaced, not merged");
  assert.deepEqual(readdirSync(root).filter((n) => n.startsWith(".vs-dist-")), []);
});

test("Solid952 M2: a failing vite leaves the old dist and no stage dir", () => {
  const root = tmp();
  put(root, "dist/index.html", "old build");
  const r = viteBuild(root, { exists: () => true, exec: () => { throw Object.assign(new Error("boom"), { stderr: "error: bad import" }); } });
  assert.equal(r.ok, false);
  assert.match(r.error, /vite build failed: error: bad import/);
  assert.equal(readFileSync(join(root, "dist", "index.html"), "utf8"), "old build");
  assert.deepEqual(readdirSync(root).filter((n) => n.startsWith(".vs-dist-")), []);
});

test("sync-runtime inside `npm run build` refuses (exit-worthy) when vite wrote no dist/index.html", () => {
  const dir = tmp();
  const g = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
  g("init", "-q", "--template=");
  g("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "seed");
  mkdirSync(join(dir, "dist")); // vite's emptied outDir with nothing written
  const runtime = join(tmp(), "runtime");
  const lines = [];
  const res = runSync({ repoRoot: dir, env: { LOCALAPPDATA: tmp(), VIBESQUAD_HOME: tmp(), VIBESQUAD_RUNTIME_DIR: runtime, npm_lifecycle_event: "build" },
    build: () => assert.fail("no recursive build"), log: (l) => lines.push(l) });
  assert.equal(res.synced, false);
  assert.ok(res.refused.includes(SYNC_EMPTY), res.refused);
  assert.match(lines.join("\n"), /refused: vite build exited 0/);
});

test("Solid952 M2: `npm run build` builds through the stage-dir helper right before sync", () => {
  const script = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts.build;
  assert.match(script, /&& node server\/build-dist\.mjs && node server\/sync-runtime\.mjs$/);
  assert.doesNotMatch(script, /vite build|--clear-dist-index/);
});

test("Solid952 M2: server/build-dist.mjs exits non-zero for a no-op vite and keeps the old dist/index.html", () => {
  const dir = tmp();
  // A fake vite that exits 0 writing nothing, while "another writer" has just created dist/index.html.
  put(dir, "node_modules/vite/bin/vite.js", 'require("node:fs").mkdirSync("dist", { recursive: true }); require("node:fs").writeFileSync("dist/index.html", "racer");\n');
  put(dir, "package.json", '{"type":"commonjs"}');
  const r = spawnSync(process.execPath, [join(ROOT, "server", "build-dist.mjs")], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /wrote no dist\/index\.html/);
  assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith(".vs-dist-")), []);
  // Null path: a vite that writes into its --outDir passes and dist/ becomes that build.
  put(dir, "node_modules/vite/bin/vite.js", 'const a = process.argv; const o = a[a.indexOf("--outDir") + 1]; require("node:fs").writeFileSync(o + "/index.html", "real build");\n');
  const ok = spawnSync(process.execPath, [join(ROOT, "server", "build-dist.mjs")], { cwd: dir, encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(readFileSync(join(dir, "dist", "index.html"), "utf8"), "real build");
});

test("Solid928 M1: a no-op `npm run build` without Git HEAD (not a repo / no commit) still refuses and exits non-zero", () => {
  for (const init of [false, true]) {
    const dir = tmp();
    if (init) execFileSync("git", ["init", "-q", "--template="], { cwd: dir }); // a repo with no commit: HEAD unresolvable
    mkdirSync(join(dir, "dist")); // vite exited 0 and wrote nothing
    const runtime = join(tmp(), "runtime");
    const lines = [];
    const res = runSync({ repoRoot: dir, env: { LOCALAPPDATA: tmp(), VIBESQUAD_HOME: tmp(), VIBESQUAD_RUNTIME_DIR: runtime, npm_lifecycle_event: "build" },
      build: () => assert.fail("no recursive build"), log: (l) => lines.push(l) });
    assert.equal(res.synced, false);
    assert.ok(res.refused?.includes(SYNC_EMPTY), JSON.stringify(res));
    assert.match(lines.join("\n"), /refused: vite build exited 0/);
    assert.equal(existsSync(join(dir, "dist", ".vs-build.json")), false);
    assert.equal(existsSync(join(runtime, "dist", "index.html")), false);
    const prev = process.exitCode;
    try { finishSync(res); assert.equal(process.exitCode, 1, "npm run build exits non-zero"); } finally { process.exitCode = prev; }
  }
});

test("Solid936 M2: a no-op `npm run build` refuses before any git call (git rev-parse HEAD never runs)", () => {
  const dir = tmp();
  mkdirSync(join(dir, "dist")); // vite exited 0 and wrote nothing
  const runtime = join(tmp(), "runtime");
  const gitCalls = [];
  const res = runSync({ repoRoot: dir, env: { LOCALAPPDATA: tmp(), VIBESQUAD_HOME: tmp(), VIBESQUAD_RUNTIME_DIR: runtime, npm_lifecycle_event: "build" },
    git: (_root, ...args) => { gitCalls.push(args.join(" ")); return "0".repeat(40); },
    build: () => assert.fail("no recursive build"), log: () => {} });
  assert.equal(res.synced, false);
  assert.ok(res.refused?.includes(SYNC_EMPTY), JSON.stringify(res));
  assert.deepEqual(gitCalls, [], "no git call, not even rev-parse HEAD, before the empty-build refusal");
  // Null path: with dist/index.html present the same post-build run does reach git (rev-parse HEAD for the stamp).
  put(dir, "dist/index.html", "fresh build");
  runSync({ repoRoot: dir, env: { LOCALAPPDATA: tmp(), VIBESQUAD_HOME: tmp(), VIBESQUAD_RUNTIME_DIR: join(tmp(), "runtime"), npm_lifecycle_event: "build" },
    git: (_root, ...args) => { gitCalls.push(args.join(" ")); throw new Error("not a repo"); },
    build: () => assert.fail("no recursive build"), log: () => {} });
  assert.ok(gitCalls.includes("rev-parse HEAD"), JSON.stringify(gitCalls));
});

test("Solid942 H1: a valid .vs-build.json beside a missing dist/index.html is stale, rebuilt, and fails loudly if still empty", () => {
  const dir = tmp();
  const g = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
  g("init", "-q", "--template=");
  put(dir, "src/App.tsx", "x");
  g("add", "-A");
  g("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "seed");
  const head = g("rev-parse", "HEAD");
  // A failed build left a stamp that matches HEAD, but no index.html.
  put(dir, "dist/.vs-build.json", JSON.stringify({ commit: head, dirty: false, ui: "", builtAt: new Date().toISOString() }));
  const env = () => ({ LOCALAPPDATA: tmp(), VIBESQUAD_HOME: tmp(), VIBESQUAD_RUNTIME_DIR: join(tmp(), "runtime") });
  // Direct: the stamp alone is not trusted.
  assert.equal(distStatus(dir, head).stale, true);
  assert.match(distStatus(dir, head).reason, /index\.html is missing/);
  // Rebuild that still writes nothing: refused loudly, never synced.
  let builds = 0;
  const lines = [];
  const res = runSync({ repoRoot: dir, env: env(), build: () => { builds++; return viteBuild(dir, { exec: () => "", exists: () => true }); }, log: (l) => lines.push(l) });
  assert.equal(builds, 1, "stale dist is rebuilt, not trusted");
  assert.equal(res.synced, false);
  assert.ok(String(res.refused).includes(SYNC_EMPTY), JSON.stringify(res));
  assert.notEqual(res.runtimeIndex, false);
  // Null path: a rebuild that writes index.html syncs and the runtime has it.
  const ok = runSync({ repoRoot: dir, env: env(), build: () => { put(dir, "dist/index.html", "<html></html>"); return { ok: true }; }, log: () => {} });
  assert.equal(ok.built, true);
});

test("Solid942 H1: syncRuntimeDir refuses a staged copy with no dist/index.html when frontend sources exist", () => {
  const dir = tmp();
  const g = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
  g("init", "-q", "--template=");
  put(dir, "src/App.tsx", "x");
  g("add", "-A");
  g("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "seed");
  const runtime = join(tmp(), "runtime");
  const r = syncRuntimeDir(dir, { env: { LOCALAPPDATA: tmp(), VIBESQUAD_HOME: tmp(), VIBESQUAD_RUNTIME_DIR: runtime } });
  assert.equal(r.synced, false);
  assert.match(r.error, /missing dist\/index\.html/);
});

test("Solid957 M1: a failed promotion restores the old dist (fault injection on the stage rename)", () => {
  const root = tmp();
  put(root, "dist/index.html", "old build");
  const stage = makeStageDir(root);
  put(stage, "index.html", "new build");
  const realRename = fs.renameSync;
  let calls = 0;
  const restore = patchRename((from, to) => { calls++; if (calls === 2) throw Object.assign(new Error("EXDEV injected"), { code: "EXDEV" }); return realRename(from, to); });
  try {
    assert.throws(() => promoteStage(root, stage), /EXDEV injected/);
  } finally { restore(); }
  assert.equal(readFileSync(join(root, "dist", "index.html"), "utf8"), "old build", "old dist restored");
  assert.deepEqual(readdirSync(root).filter((n) => n.startsWith(".vs-dist-old-")), [], "no backup left when restore worked");
  discardStage(stage);
});

test("Solid957 M1: promotion plus restore failure names the stranded backup and the restore error", () => {
  const root = tmp();
  put(root, "dist/index.html", "old build");
  const stage = makeStageDir(root);
  put(stage, "index.html", "new build");
  const realRename = fs.renameSync;
  let calls = 0;
  const restore = patchRename((from, to) => {
    calls++;
    if (calls === 2) throw Object.assign(new Error("install injected"), { code: "EIO" });
    if (calls === 3) throw Object.assign(new Error("restore injected"), { code: "EACCES" });
    return realRename(from, to);
  });
  let err;
  try { promoteStage(root, stage); } catch (e) { err = e; } finally { restore(); }
  assert.ok(err, "must throw");
  const [backup] = readdirSync(root).filter((n) => n.startsWith(".vs-dist-old-"));
  assert.ok(backup, "the last good build stays on disk");
  assert.equal(readFileSync(join(root, backup, "index.html"), "utf8"), "old build");
  assert.ok(err.message.includes(join(root, backup)), err.message);
  assert.match(err.message, /install injected/);
  assert.match(err.message, /restore injected/);
  discardStage(stage);
});

test("Solid957 L1: ensureDist's default build runs vite from node_modules with a stage outDir and promotes it", async () => {
  const root = tmp();
  put(root, "src/App.tsx", "x");
  put(root, "dist/index.html", "old");
  // Fake vite: writes index.html into the --outDir it was given (and records its args).
  put(root, "node_modules/vite/bin/vite.js", `const fs = require("node:fs"); const path = require("node:path");
const a = process.argv.slice(2); const out = a[a.indexOf("--outDir") + 1];
fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, "index.html"), "fake vite " + a[0]);\n`);
  await ensureDist({ repoRoot: root, override: null });
  assert.equal(readFileSync(join(root, "dist", "index.html"), "utf8"), "fake vite build");
  assert.ok(existsSync(join(root, "dist", ".build-stamp")));
  assert.deepEqual(readdirSync(root).filter((n) => n.startsWith(".vs-dist-")), []);
});

test("Solid957 L1: ensureDist's default build refuses a fake vite that exits 0 and writes nothing", async () => {
  const root = tmp();
  put(root, "src/App.tsx", "x");
  put(root, "dist/index.html", "existing");
  put(root, "node_modules/vite/bin/vite.js", "process.exit(0);\n");
  await assert.rejects(ensureDist({ repoRoot: root, override: null }), (e) => e.message.includes(ENV_EMPTY));
  assert.equal(readFileSync(join(root, "dist", "index.html"), "utf8"), "existing");
});
