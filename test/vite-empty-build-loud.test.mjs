// Solid916: `await import("./restart-coord.mjs")` at the top of server/lead-handoff.mjs and server/watch-sets.mjs (both
// reached from vite.config.ts) made `vite build` exit 0 with no output and no dist/index.html. These tests pin:
// (1) an AST walk with vite's own parser can find a top-level await (the guard itself is tested);
// (2) ensureDist (scripts/ui-overlap/env.mjs) throws when a build exits 0 without writing dist/index.html;
// (3) sync-runtime's viteBuild and the `npm run build` sync path refuse the same empty build, even over an old index.html
//     (Solid922: the old index.html is removed before the build; no mtime compare, so same-mtime rewrites pass).
// Hermetic: temp dirs and fake builds only, no real vite.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAst } from "vite";
import { EMPTY_BUILD_ERROR as ENV_EMPTY, ensureDist } from "../scripts/ui-overlap/env.mjs";
import { EMPTY_BUILD_ERROR as SYNC_EMPTY, distStatus, finishSync, runSync, syncRuntimeDir, viteBuild } from "../server/sync-runtime.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "vs-empty-build-")); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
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

test("ensureDist throws when the build leaves an old dist/index.html untouched", async () => {
  const root = tmp();
  put(root, "src/App.tsx", "x");
  put(root, "dist/index.html", "old"); // no stamp: needs a build
  await assert.rejects(ensureDist({ repoRoot: root, override: null, build: async () => {} }), (e) => e.message.includes(ENV_EMPTY) && /is missing/.test(e.message));
  assert.equal(existsSync(join(root, "dist", "index.html")), false, "the old index.html is not left behind to be served");
  assert.equal(existsSync(join(root, "dist", ".build-stamp")), false, "no stamp for a no-op build");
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

test("sync-runtime viteBuild refuses an exit-0 build without dist/index.html", () => {
  const r = viteBuild("/repo", { exec: () => "", exists: () => true, clearIndex: () => {}, indexExists: () => false });
  assert.equal(r.ok, false);
  assert.ok(r.error.includes(SYNC_EMPTY), r.error);
  assert.match(r.error, /is missing/);
});

test("Solid922: sync-runtime viteBuild removes an old dist/index.html first, so a no-op build is refused", () => {
  const root = tmp();
  put(root, "dist/index.html", "old build");
  const r = viteBuild(root, { exec: () => "", exists: () => true });
  assert.equal(r.ok, false);
  assert.match(r.error, /is missing/);
  assert.equal(existsSync(join(root, "dist", "index.html")), false);
});

test("Solid922 L1: sync-runtime viteBuild accepts a real rebuild that keeps the identical mtimeNs", () => {
  const root = tmp();
  put(root, "dist/index.html", "old build");
  const rewrite = rewriteSameMtime(root, "new build");
  assert.deepEqual(viteBuild(root, { exec: () => { rewrite(); return ""; }, exists: () => true }), { ok: true });
  assert.equal(readFileSync(join(root, "dist", "index.html"), "utf8"), "new build");
});

test("viteBuild refuses loudly when the old dist/index.html cannot be removed", () => {
  const r = viteBuild("/repo", { exec: () => assert.fail("no build after a failed clear"), exists: () => true, clearIndex: () => { throw new Error("EBUSY"); } });
  assert.equal(r.ok, false);
  assert.match(r.error, /could not remove the old dist\/index.html.*EBUSY/);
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

test("Solid922 M1: `npm run build` clears dist/index.html right before vite build", () => {
  const script = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts.build;
  assert.match(script, /&& node server\/sync-runtime\.mjs --clear-dist-index && vite build && node server\/sync-runtime\.mjs$/);
});

test("Solid922 M1: a no-op `npm run build` over an old dist/index.html is refused and never stamped or synced", () => {
  const dir = tmp();
  const g = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
  g("init", "-q", "--template=");
  g("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "seed");
  put(dir, "dist/index.html", "old build");
  // The build script's pre-vite step, run as npm runs it (cwd = package root); then vite exits 0 writing nothing.
  execFileSync(process.execPath, [join(ROOT, "server", "sync-runtime.mjs"), "--clear-dist-index"], { cwd: dir, env: { ...process.env, npm_lifecycle_event: "build" } });
  assert.equal(existsSync(join(dir, "dist", "index.html")), false);
  const runtime = join(tmp(), "runtime");
  const lines = [];
  const res = runSync({ repoRoot: dir, env: { LOCALAPPDATA: tmp(), VIBESQUAD_HOME: tmp(), VIBESQUAD_RUNTIME_DIR: runtime, npm_lifecycle_event: "build" },
    build: () => assert.fail("no recursive build"), log: (l) => lines.push(l) });
  assert.equal(res.synced, false);
  assert.ok(res.refused.includes(SYNC_EMPTY), res.refused);
  assert.equal(existsSync(join(dir, "dist", ".vs-build.json")), false, "old build never stamped as HEAD");
  assert.equal(existsSync(join(runtime, "dist", "index.html")), false, "old build never synced");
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
