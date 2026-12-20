import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DIST_KEEP_BUILDS,
  orderSyncFiles,
  pruneOldDistAssets,
  syncRuntimeDir,
} from "../server/sync-runtime.mjs";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "commit.gpgsign",
  GIT_CONFIG_VALUE_0: "false",
};
const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: GIT_ENV }).trim();

const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "vs-dist-swap-")); tmpDirs.push(d); return d; };
const put = (dir, rel, text) => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), text);
};

function makeRepo() {
  const dir = tmp();
  git(dir, "init", "-q", "-b", "master");
  put(dir, "server/serve.mjs", "export const v = 1;\n");
  put(dir, ".gitignore", "dist/\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

function makeEnv() {
  const lad = tmp();
  const runtime = join(lad, "VibeSquad", "runtime");
  const home = tmp();
  return { runtime, home, env: { LOCALAPPDATA: lad, VIBESQUAD_HOME: home, VIBESQUAD_RUNTIME_DIR: runtime } };
}

/** Extract every asset path referenced by `<script src="/assets/...">` or `<link href="/assets/...">` in index.html. */
function referencedAssets(html) {
  const out = [];
  for (const m of html.matchAll(/(?:src|href)="\/([^"]+)"/g)) out.push(m[1]);
  return out;
}

test("orderSyncFiles always places dist/index.html strictly last, after assets and other dist files", () => {
  const ordered = orderSyncFiles([
    "dist/manifest.json",
    "dist/index.html",
    "dist/sw.js",
    "dist/assets/app-new.js",
    "dist/assets/style-new.css",
    "server/serve.mjs",
    "dist/vite.svg",
  ]);
  assert.equal(ordered.at(-1), "dist/index.html");
  const idxPos = ordered.indexOf("dist/index.html");
  for (const f of ["dist/assets/app-new.js", "dist/assets/style-new.css", "dist/manifest.json", "dist/sw.js", "dist/vite.svg", "server/serve.mjs"]) {
    assert.ok(ordered.indexOf(f) < idxPos, `${f} must be placed before dist/index.html`);
  }
});

test("idea-2975 P2: syncRuntimeDir places all dist/assets and non-index dist files first, then swaps dist/index.html last in a single rename", () => {
  const dir = makeRepo();
  const { runtime, env } = makeEnv();

  // Seed live runtime with build v1
  put(dir, "dist/assets/app-v1.js", "console.log('v1');");
  put(dir, "dist/assets/style-v1.css", "body{color:red}");
  put(dir, "dist/manifest.json", '{"v":1}');
  put(dir, "dist/index.html", '<link href="/assets/style-v1.css"><script src="/assets/app-v1.js"></script>');
  assert.equal(syncRuntimeDir(dir, { env }).synced, true);

  // Prepare build v2 in repo dist/
  rmSync(join(dir, "dist"), { recursive: true, force: true });
  put(dir, "dist/assets/app-v2.js", "console.log('v2');");
  put(dir, "dist/assets/style-v2.css", "body{color:blue}");
  put(dir, "dist/manifest.json", '{"v":2}');
  put(dir, "dist/sw.js", "// sw v2");
  put(dir, "dist/index.html", '<link href="/assets/style-v2.css"><script src="/assets/app-v2.js"></script>');

  const renames = [];
  const rename = (src, dst) => {
    const s = src.replace(/\\/g, "/");
    const d = dst.replace(/\\/g, "/");
    renames.push({ src: s, dst: d });
    renameSync(src, dst);
  };

  const res = syncRuntimeDir(dir, { env, ops: { rename } });
  assert.equal(res.synced, true);

  // dist/index.html must appear in exactly ONE rename (stage -> runtime/dist/index.html), never moved out to backup first.
  const indexRenames = renames.filter((r) => r.src.endsWith("/dist/index.html") || r.dst.endsWith("/dist/index.html"));
  assert.equal(indexRenames.length, 1, "dist/index.html must be replaced in a single atomic rename");
  assert.ok(indexRenames[0].dst.endsWith("/dist/index.html"), "the single rename must target runtime/dist/index.html");

  // And that single rename must be the very last rename of the sync.
  assert.equal(renames.at(-1), indexRenames[0], "dist/index.html rename must happen strictly last");

  // Old hashed chunks are still present on disk for already-open tabs.
  assert.equal(existsSync(join(runtime, "dist", "assets", "app-v1.js")), true);
  assert.equal(existsSync(join(runtime, "dist", "assets", "style-v1.css")), true);
  // New chunks and index are live.
  assert.equal(existsSync(join(runtime, "dist", "assets", "app-v2.js")), true);
  assert.equal(existsSync(join(runtime, "dist", "sw.js")), true);
  assert.match(readFileSync(join(runtime, "dist", "index.html"), "utf8"), /app-v2\.js/);
});

test("idea-2975 P2: fresh-load race simulation — at every single rename boundary, index.html exists and all its chunks exist", () => {
  const dir = makeRepo();
  const { runtime, env } = makeEnv();

  // Build v1
  put(dir, "dist/assets/chunk-a1.js", "a1");
  put(dir, "dist/assets/chunk-b1.css", "b1");
  put(dir, "dist/manifest.json", '{"v":1}');
  put(dir, "dist/index.html", '<link href="/assets/chunk-b1.css"><script src="/assets/chunk-a1.js"></script><link href="/manifest.json">');
  assert.equal(syncRuntimeDir(dir, { env }).synced, true);

  // Build v2 with completely different hashed chunks + extra non-index files sorting after index.html
  rmSync(join(dir, "dist"), { recursive: true, force: true });
  put(dir, "dist/assets/chunk-a2.js", "a2");
  put(dir, "dist/assets/chunk-b2.css", "b2");
  put(dir, "dist/manifest.json", '{"v":2}');
  put(dir, "dist/zebra-worker.js", "z2");
  put(dir, "dist/index.html", '<link href="/assets/chunk-b2.css"><script src="/assets/chunk-a2.js"></script><link href="/manifest.json"><script src="/zebra-worker.js"></script>');

  const checkFreshLoad = (phase) => {
    const idxPath = join(runtime, "dist", "index.html");
    assert.equal(existsSync(idxPath), true, `index.html must exist (${phase})`);
    const html = readFileSync(idxPath, "utf8");
    const refs = referencedAssets(html);
    assert.ok(refs.length > 0, `index.html must reference assets (${phase})`);
    for (const ref of refs) {
      assert.equal(existsSync(join(runtime, "dist", ref)), true, `referenced asset ${ref} must exist on disk (${phase})`);
    }
  };

  let steps = 0;
  const rename = (src, dst) => {
    checkFreshLoad(`before rename #${steps}: ${dst}`);
    renameSync(src, dst);
    checkFreshLoad(`after rename #${steps}: ${dst}`);
    steps++;
  };

  const res = syncRuntimeDir(dir, { env, ops: { rename } });
  assert.equal(res.synced, true);
  assert.ok(steps >= 5, "expected multiple rename steps during swap");
  assert.match(readFileSync(join(runtime, "dist", "index.html"), "utf8"), /chunk-a2\.js/);
});

test("idea-2975 P2 H2: index.html is published strictly after stale moves; rollback on stale-move failure never exposes new HTML or 404s", () => {
  const dir = makeRepo();
  const { runtime, env } = makeEnv();

  put(dir, "dist/assets/app-v1.js", "v1");
  put(dir, "dist/index.html", '<script src="/assets/app-v1.js"></script>');
  assert.equal(syncRuntimeDir(dir, { env }).synced, true);

  // Plant a stale mirrored file whose removal will fail during sync.
  put(runtime, "server/stale-boom.mjs", "stale");
  rmSync(join(dir, "dist"), { recursive: true, force: true });
  put(dir, "dist/assets/app-v2.js", "v2");
  put(dir, "dist/index.html", '<script src="/assets/app-v2.js"></script>');

  const seenHtmlSnapshots = [];
  let indexTouched = false;
  const rename = (src, dst) => {
    const s = src.replace(/\\/g, "/");
    const d = dst.replace(/\\/g, "/");
    if (s.endsWith("/dist/index.html") || d.endsWith("/dist/index.html")) indexTouched = true;
    // Simulate a client fetching index.html mid-sync at every rename boundary
    seenHtmlSnapshots.push(readFileSync(join(runtime, "dist", "index.html"), "utf8"));
    if (s.endsWith("/server/stale-boom.mjs")) {
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    }
    renameSync(src, dst);
  };

  const res = syncRuntimeDir(dir, { env, ops: { rename } });
  assert.equal(res.synced, false);
  assert.match(res.error, /EBUSY/);
  assert.equal(indexTouched, false, "dist/index.html must not be swapped before stale runtime moves succeed");
  assert.equal(readFileSync(join(runtime, "dist", "index.html"), "utf8"), '<script src="/assets/app-v1.js"></script>');

  // Every client that received HTML at ANY point during the failed sync must still find all its chunks (0 404s) AFTER rollback.
  assert.ok(seenHtmlSnapshots.length > 0);
  for (const html of [...seenHtmlSnapshots, readFileSync(join(runtime, "dist", "index.html"), "utf8")]) {
    assert.equal(html, '<script src="/assets/app-v1.js"></script>', "new HTML must never be served before stale moves succeed");
    for (const ref of referencedAssets(html)) {
      assert.equal(existsSync(join(runtime, "dist", ref)), true, `client asset ${ref} must exist after rollback (no 404)`);
    }
  }

  // Also verify that if the final dist/index.html rename itself fails, old index.html stays live and all its assets exist.
  rmSync(join(runtime, "server", "stale-boom.mjs"), { force: true });
  const failIndex = (src, dst) => {
    if (dst.replace(/\\/g, "/").endsWith("/dist/index.html")) {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    }
    renameSync(src, dst);
  };
  const res2 = syncRuntimeDir(dir, { env, ops: { rename: failIndex } });
  assert.equal(res2.synced, false);
  assert.match(res2.error, /EPERM/);
  assert.equal(readFileSync(join(runtime, "dist", "index.html"), "utf8"), '<script src="/assets/app-v1.js"></script>');
  assert.equal(existsSync(join(runtime, "dist", "assets", "app-v1.js")), true);
});

test("idea-2975 P2: bounded prune keeps chunks from last N distinct builds and files younger than maxAgeMs, prunes older excess", () => {
  const dir = makeRepo();
  const { runtime, env } = makeEnv();
  const baseTime = Date.parse("2026-12-20T00:00:00Z");
  const DAY = 24 * 60 * 60 * 1000;

  // Sync 4 distinct UI builds with keepBuilds=2 and maxAgeMs=0 (pure build-count bound)
  for (let i = 1; i <= 4; i++) {
    rmSync(join(dir, "dist"), { recursive: true, force: true });
    put(dir, `dist/assets/app-v${i}.js`, `v${i}`);
    put(dir, "dist/index.html", `<script src="/assets/app-v${i}.js"></script>`);
    const res = syncRuntimeDir(dir, {
      env,
      distKeepBuilds: 2,
      distMaxAgeMs: 0,
      now: () => baseTime + i * 60_000,
    });
    assert.equal(res.synced, true);
    if (i <= 2) {
      assert.deepEqual(res.prunedDistAssets, []);
    } else {
      assert.deepEqual(res.prunedDistAssets, [`dist/assets/app-v${i - 2}.js`]);
    }
  }

  // Builds 3 and 4 remain; builds 1 and 2 were pruned.
  assert.equal(existsSync(join(runtime, "dist", "assets", "app-v1.js")), false);
  assert.equal(existsSync(join(runtime, "dist", "assets", "app-v2.js")), false);
  assert.equal(existsSync(join(runtime, "dist", "assets", "app-v3.js")), true);
  assert.equal(existsSync(join(runtime, "dist", "assets", "app-v4.js")), true);

  // Repeated syncs of the SAME build (e.g. server-only commits) must NOT evict build 3!
  for (let k = 0; k < 5; k++) {
    const res = syncRuntimeDir(dir, {
      env,
      distKeepBuilds: 2,
      distMaxAgeMs: 0,
      now: () => baseTime + (10 + k) * 60_000,
    });
    assert.equal(res.synced, true);
    assert.deepEqual(res.prunedDistAssets, []);
  }
  assert.equal(existsSync(join(runtime, "dist", "assets", "app-v3.js")), true, "same-build re-syncs must not evict previous distinct build");

  // Age retention: a file outside the last N builds is STILL kept if younger than maxAgeMs, and pruned once older.
  const orphanYoung = join(runtime, "dist", "assets", "orphan-young.js");
  const orphanOld = join(runtime, "dist", "assets", "orphan-old.js");
  writeFileSync(orphanYoung, "young");
  writeFileSync(orphanOld, "old");
  const nowMs = baseTime + 20 * DAY;
  utimesSync(orphanYoung, (nowMs - 2 * DAY) / 1000, (nowMs - 2 * DAY) / 1000);
  utimesSync(orphanOld, (nowMs - 10 * DAY) / 1000, (nowMs - 10 * DAY) / 1000);

  const pruned = pruneOldDistAssets(runtime, ["dist/assets/app-v4.js"], {
    keepBuilds: 2,
    maxAgeMs: 7 * DAY,
    now: () => nowMs,
  });
  assert.deepEqual(pruned, ["dist/assets/orphan-old.js"]);
  assert.equal(existsSync(orphanYoung), true, "young file within maxAgeMs is retained");
  assert.equal(existsSync(orphanOld), false, "old file beyond maxAgeMs and keepBuilds is pruned");
  assert.equal(existsSync(join(runtime, "dist", "index.html")), true, "index.html is never pruned");
  assert.ok(DIST_KEEP_BUILDS >= 2, "default keepBuilds keeps at least 2 builds");
});
