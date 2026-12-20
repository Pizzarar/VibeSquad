import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DIST_ASSET_HISTORY_FILE,
  DIST_KEEP_BUILDS,
  DIST_OWNED_ASSETS_FILE,
  extractDistIndexAssetRefs,
  isViteHashedAsset,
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

const sha256 = (s) => createHash("sha256").update(s).digest("hex");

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

test("idea-2975 P2 H3: bounded prune keeps chunks from last N distinct builds and files younger than maxAgeMs, prunes ONLY old Vite-hashed assets", () => {
  assert.equal(isViteHashedAsset("dist/assets/index-D4f8aK2b.js"), true);
  assert.equal(isViteHashedAsset("dist/assets/style-1a2b3c4d.css"), true);
  assert.equal(isViteHashedAsset("dist/assets/orphan-old.js"), false);
  assert.equal(isViteHashedAsset("dist/assets/custom-manual-file.js"), false);
  assert.equal(isViteHashedAsset("dist/index.html"), false);

  const dir = makeRepo();
  const { runtime, env } = makeEnv();
  const baseTime = Date.parse("2026-12-20T00:00:00Z");
  const DAY = 24 * 60 * 60 * 1000;
  const hashes = ["A1b2C3d1", "A1b2C3d2", "A1b2C3d3", "A1b2C3d4"];

  // Sync 4 distinct UI builds with keepBuilds=2 and maxAgeMs=0 (pure build-count bound)
  for (let i = 0; i < hashes.length; i++) {
    rmSync(join(dir, "dist"), { recursive: true, force: true });
    put(dir, `dist/assets/app-${hashes[i]}.js`, `v${i + 1}`);
    put(dir, "dist/index.html", `<script src="/assets/app-${hashes[i]}.js"></script>`);
    const res = syncRuntimeDir(dir, {
      env,
      distKeepBuilds: 2,
      distMaxAgeMs: 0,
      now: () => baseTime + (i + 1) * 60_000,
    });
    assert.equal(res.synced, true);
    if (i < 2) {
      assert.deepEqual(res.prunedDistAssets, []);
    } else {
      assert.deepEqual(res.prunedDistAssets, [`dist/assets/app-${hashes[i - 2]}.js`]);
    }
  }

  // Builds 3 and 4 remain; builds 1 and 2 were pruned.
  assert.equal(existsSync(join(runtime, "dist", "assets", `app-${hashes[0]}.js`)), false);
  assert.equal(existsSync(join(runtime, "dist", "assets", `app-${hashes[1]}.js`)), false);
  assert.equal(existsSync(join(runtime, "dist", "assets", `app-${hashes[2]}.js`)), true);
  assert.equal(existsSync(join(runtime, "dist", "assets", `app-${hashes[3]}.js`)), true);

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
  assert.equal(existsSync(join(runtime, "dist", "assets", `app-${hashes[2]}.js`)), true, "same-build re-syncs must not evict previous distinct build");

  // Age retention + owned-assets ledger restriction:
  // - young owned asset is retained (within maxAgeMs)
  // - old owned asset is pruned (beyond maxAgeMs and keepBuilds)
  // - old manually placed files (`orphan-old.js` AND `brand-20261220.svg` which looks hash-like) are NEVER pruned
  const ownedYoung = join(runtime, "dist", "assets", "chunk-Young1234.js");
  const ownedOld = join(runtime, "dist", "assets", "chunk-DeadBeef1.js");
  const unhashedOld = join(runtime, "dist", "assets", "orphan-old.js");
  const manualBrand = join(runtime, "dist", "assets", "brand-20261220.svg");
  writeFileSync(ownedYoung, "young");
  writeFileSync(ownedOld, "old-owned");
  writeFileSync(unhashedOld, "old-unhashed");
  writeFileSync(manualBrand, "<svg>brand</svg>");
  // Record ONLY the sync-owned chunks in the owned-assets ledger with their SHA-256 hashes (manual files are never recorded)
  const ledgerPath = join(runtime, DIST_OWNED_ASSETS_FILE);
  const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
  ledger.assets["dist/assets/chunk-Young1234.js"] = sha256("young");
  ledger.assets["dist/assets/chunk-DeadBeef1.js"] = sha256("old-owned");
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2), "utf8");

  const nowMs = baseTime + 20 * DAY;
  utimesSync(ownedYoung, (nowMs - 2 * DAY) / 1000, (nowMs - 2 * DAY) / 1000);
  utimesSync(ownedOld, (nowMs - 10 * DAY) / 1000, (nowMs - 10 * DAY) / 1000);
  utimesSync(unhashedOld, (nowMs - 30 * DAY) / 1000, (nowMs - 30 * DAY) / 1000);
  utimesSync(manualBrand, (nowMs - 30 * DAY) / 1000, (nowMs - 30 * DAY) / 1000);

  const pruned = pruneOldDistAssets(runtime, [`dist/assets/app-${hashes[3]}.js`], {
    keepBuilds: 2,
    maxAgeMs: 7 * DAY,
    now: () => nowMs,
  });
  assert.deepEqual(pruned, ["dist/assets/chunk-DeadBeef1.js"]);
  assert.equal(existsSync(ownedYoung), true, "young owned file within maxAgeMs is retained");
  assert.equal(existsSync(ownedOld), false, "old owned file beyond maxAgeMs and keepBuilds is pruned");
  assert.equal(existsSync(unhashedOld), true, "unowned unhashed file must NEVER be pruned");
  assert.equal(existsSync(manualBrand), true, "manually placed brand-20261220.svg must NEVER be pruned");
  assert.equal(existsSync(join(runtime, "dist", "index.html")), true, "index.html is never pruned");
  assert.ok(DIST_KEEP_BUILDS >= 2, "default keepBuilds keeps at least 2 builds");
});

test("idea-2975 P2 r2 H2: manually placed dist/assets/brand-20261220.svg is never in owned-assets ledger and never deleted across syncs", () => {
  const dir = makeRepo();
  const { runtime, env } = makeEnv();
  const baseTime = Date.parse("2026-12-20T00:00:00Z");
  const DAY = 24 * 60 * 60 * 1000;

  // Seed build 1 and manually place dist/assets/brand-20261220.svg in the live runtime
  put(dir, "dist/assets/app-B1a2C3d4.js", "v1");
  put(dir, "dist/index.html", '<script src="/assets/app-B1a2C3d4.js"></script>');
  assert.equal(syncRuntimeDir(dir, { env, distKeepBuilds: 1, distMaxAgeMs: 0, now: () => baseTime }).synced, true);

  const manualSvg = join(runtime, "dist", "assets", "brand-20261220.svg");
  writeFileSync(manualSvg, "<svg>manual-brand</svg>");
  utimesSync(manualSvg, (baseTime - 30 * DAY) / 1000, (baseTime - 30 * DAY) / 1000);

  // Sync 3 more distinct builds with keepBuilds=1, maxAgeMs=0 (aggressive prune)
  for (const [i, hash] of ["B2a2C3d4", "B3a2C3d4", "B4a2C3d4"].entries()) {
    rmSync(join(dir, "dist"), { recursive: true, force: true });
    put(dir, `dist/assets/app-${hash}.js`, `v${i + 2}`);
    put(dir, "dist/index.html", `<script src="/assets/app-${hash}.js"></script>`);
    const res = syncRuntimeDir(dir, {
      env,
      distKeepBuilds: 1,
      distMaxAgeMs: 0,
      now: () => baseTime + (i + 1) * DAY,
    });
    assert.equal(res.synced, true);
    assert.equal(res.prunedDistAssets.includes("dist/assets/brand-20261220.svg"), false);
  }

  // Old synced builds were pruned, latest build and manually placed brand-20261220.svg remain
  assert.equal(existsSync(join(runtime, "dist", "assets", "app-B1a2C3d4.js")), false);
  assert.equal(existsSync(join(runtime, "dist", "assets", "app-B4a2C3d4.js")), true);
  assert.equal(existsSync(manualSvg), true, "manually placed dist/assets/brand-20261220.svg must NEVER be deleted");
  const ledger = JSON.parse(readFileSync(join(runtime, DIST_OWNED_ASSETS_FILE), "utf8"));
  assert.equal("dist/assets/brand-20261220.svg" in ledger.assets, false);
  assert.deepEqual(Object.keys(ledger.assets), ["dist/assets/app-B4a2C3d4.js"]);
  assert.equal(ledger.assets["dist/assets/app-B4a2C3d4.js"], sha256("v4"));
});

test("idea-2975 P2 H3: pruneOldDistAssets enforces realpath containment and refuses symlinks/junctions", () => {
  const outside = tmp();
  const outsideFile = join(outside, "victim-DeadBeef9.js");
  writeFileSync(outsideFile, "precious");

  // Case 1: dist/assets is a symlink pointing outside runtimeDir
  const rt1 = tmp();
  mkdirSync(join(rt1, "dist"), { recursive: true });
  symlinkSync(outside, join(rt1, "dist", "assets"), "dir");
  const pruned1 = pruneOldDistAssets(rt1, ["dist/assets/app-A1b2C3d4.js"], { keepBuilds: 1, maxAgeMs: 0 });
  assert.deepEqual(pruned1, []);
  assert.equal(existsSync(outsideFile), true, "file behind symlinked dist/assets must never be deleted");

  // Case 2: dist itself is a symlink pointing outside runtimeDir
  const outsideDist = tmp();
  mkdirSync(join(outsideDist, "assets"), { recursive: true });
  const outsideDistFile = join(outsideDist, "assets", "victim-DeadBeef8.js");
  writeFileSync(outsideDistFile, "precious");
  const rt2 = tmp();
  symlinkSync(outsideDist, join(rt2, "dist"), "dir");
  const pruned2 = pruneOldDistAssets(rt2, ["dist/assets/app-A1b2C3d4.js"], { keepBuilds: 1, maxAgeMs: 0 });
  assert.deepEqual(pruned2, []);
  assert.equal(existsSync(outsideDistFile), true, "file behind symlinked dist must never be deleted");

  // Case 3: symlinked file and symlinked subdir inside a real dist/assets/
  const rt3 = tmp();
  mkdirSync(join(rt3, "dist", "assets"), { recursive: true });
  const realOld = join(rt3, "dist", "assets", "real-DeadBeef7.js");
  writeFileSync(realOld, "old");
  // Record real-DeadBeef7.js and even link-DeadBeef6.js in the owned ledger to prove symlinks are still refused
  writeFileSync(
    join(rt3, DIST_OWNED_ASSETS_FILE),
    JSON.stringify({
      version: 2,
      assets: {
        "dist/assets/real-DeadBeef7.js": sha256("old"),
        "dist/assets/link-DeadBeef6.js": sha256("precious"),
      },
    }),
  );
  symlinkSync(outsideFile, join(rt3, "dist", "assets", "link-DeadBeef6.js"));
  symlinkSync(outside, join(rt3, "dist", "assets", "escape-dir"), "dir");
  const pruned3 = pruneOldDistAssets(rt3, ["dist/assets/app-A1b2C3d4.js"], { keepBuilds: 1, maxAgeMs: 0 });
  assert.deepEqual(pruned3, ["dist/assets/real-DeadBeef7.js"]);
  assert.equal(existsSync(outsideFile), true, "external target of symlinked asset/subdir must never be deleted");
  assert.equal(existsSync(join(rt3, "dist", "assets", "link-DeadBeef6.js")), true, "symlinked asset entry is not followed or unlinked");
});

test("idea-2975 P2 M1: incomplete staged build (index.html referencing missing asset) is refused before touching live runtime", () => {
  assert.deepEqual(
    extractDistIndexAssetRefs(
      '<link rel="stylesheet" href="./assets/style-Ab12Cd34.css?v=1"><script type="module" src="/assets/app-Ef56Gh78.js#x"></script><link rel="icon" href="/vite.svg">',
    ),
    ["dist/assets/app-Ef56Gh78.js", "dist/assets/style-Ab12Cd34.css"],
  );

  const dir = makeRepo();
  const { runtime, env } = makeEnv();

  // Seed live runtime with a valid v1 build
  put(dir, "dist/assets/app-V1a2B3c4.js", "v1");
  put(dir, "dist/index.html", '<script src="/assets/app-V1a2B3c4.js"></script>');
  assert.equal(syncRuntimeDir(dir, { env }).synced, true);

  // Stage an incomplete v2 build: index.html references a missing CSS chunk alongside an existing JS chunk
  rmSync(join(dir, "dist"), { recursive: true, force: true });
  put(dir, "dist/assets/app-V2a2B3c4.js", "v2");
  put(dir, "dist/index.html", '<link href="./assets/missing-DeadBeef1.css"><script src="/assets/app-V2a2B3c4.js"></script>');

  let renameCalled = false;
  const res = syncRuntimeDir(dir, {
    env,
    ops: { rename: (...a) => { renameCalled = true; return renameSync(...a); } },
  });
  assert.equal(res.synced, false);
  assert.match(res.error, /missing asset.*dist\/assets\/missing-DeadBeef1\.css/);
  assert.equal(renameCalled, false, "must refuse during staging verification before any live rename");
  assert.equal(readFileSync(join(runtime, "dist", "index.html"), "utf8"), '<script src="/assets/app-V1a2B3c4.js"></script>');
  assert.equal(existsSync(join(runtime, "dist", "assets", "app-V1a2B3c4.js")), true);
  assert.equal(existsSync(join(runtime, "dist", "assets", "app-V2a2B3c4.js")), false);
});

test("idea-2975 P2 r2 M1: extractDistIndexAssetRefs supports unquoted src/href and staged check is case-sensitive", () => {
  assert.deepEqual(
    extractDistIndexAssetRefs(
      '<link rel=stylesheet href=./assets/app-1234abcd.css><script type=module src=/assets/index-Ab12Cd34.js></script><link href=assets/font-9988aabb.woff2?v=2>',
    ),
    [
      "dist/assets/app-1234abcd.css",
      "dist/assets/font-9988aabb.woff2",
      "dist/assets/index-Ab12Cd34.js",
    ],
  );

  const dir = makeRepo();
  const { runtime, env } = makeEnv();

  // Seed valid v1
  put(dir, "dist/assets/app-V1a2B3c4.js", "v1");
  put(dir, "dist/index.html", '<script src="/assets/app-V1a2B3c4.js"></script>');
  assert.equal(syncRuntimeDir(dir, { env }).synced, true);

  // Case 1: unquoted src=/assets/... referencing a missing file is refused before live swap
  rmSync(join(dir, "dist"), { recursive: true, force: true });
  put(dir, "dist/assets/present-1234abcd.js", "ok");
  put(dir, "dist/index.html", "<link href=./assets/missing-1234abcd.css><script src=/assets/present-1234abcd.js></script>");
  const resUnquoted = syncRuntimeDir(dir, { env });
  assert.equal(resUnquoted.synced, false);
  assert.match(resUnquoted.error, /missing asset.*dist\/assets\/missing-1234abcd\.css/);

  // Case 2: case-mismatched asset (`Index-Ab12Cd34.js` vs `index-Ab12Cd34.js`) does NOT satisfy staged check
  rmSync(join(dir, "dist"), { recursive: true, force: true });
  put(dir, "dist/assets/Index-Ab12Cd34.js", "wrong-case");
  put(dir, "dist/index.html", "<script src=/assets/index-Ab12Cd34.js></script>");
  let renameCalled = false;
  const resCase = syncRuntimeDir(dir, {
    env,
    ops: { rename: (...a) => { renameCalled = true; return renameSync(...a); } },
  });
  assert.equal(resCase.synced, false);
  assert.match(resCase.error, /missing asset.*dist\/assets\/index-Ab12Cd34\.js/);
  assert.equal(renameCalled, false, "case-mismatched staged asset must fail before any live rename");
  assert.equal(readFileSync(join(runtime, "dist", "index.html"), "utf8"), '<script src="/assets/app-V1a2B3c4.js"></script>');
});

test("idea-2975 P1 H4: identical target files skip backup+rename so unchanged runner files never have a missing-file gap", () => {
  const dir = makeRepo();
  put(dir, "runner/server.mjs", "export const r = 1;\n");
  put(dir, "runner/runner.mjs", "export const w = 1;\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "add runner files");
  const { runtime, env } = makeEnv();

  assert.equal(syncRuntimeDir(dir, { env }).synced, true);
  assert.equal(readFileSync(join(runtime, "runner", "server.mjs"), "utf8"), "export const r = 1;\n");

  // Modify ONLY server/serve.mjs; runner/* files are byte-for-byte identical.
  put(dir, "server/serve.mjs", "export const v = 2;\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "server-only edit");

  const touched = [];
  const rename = (src, dst) => {
    const s = src.replace(/\\/g, "/");
    const d = dst.replace(/\\/g, "/");
    touched.push({ src: s, dst: d });
    // Unchanged runner files must remain present and readable at every rename boundary
    assert.equal(existsSync(join(runtime, "runner", "server.mjs")), true);
    assert.equal(existsSync(join(runtime, "runner", "runner.mjs")), true);
    renameSync(src, dst);
  };

  const res = syncRuntimeDir(dir, { env, ops: { rename } });
  assert.equal(res.synced, true);
  assert.equal(readFileSync(join(runtime, "server", "serve.mjs"), "utf8"), "export const v = 2;\n");
  assert.equal(
    touched.some((r) => r.src.includes("/runner/") || r.dst.includes("/runner/")),
    false,
    "identical runner files must skip backup+rename completely",
  );
  assert.equal(
    touched.some((r) => r.dst.endsWith("/server/serve.mjs")),
    true,
    "changed server/serve.mjs must still be promoted",
  );
});

test("idea-2975 P2 r3 H2: pruneOldDistAssets refuses symlinked owned-assets ledger and aborts cleanly", () => {
  const outside = tmp();
  const outsideFile = join(outside, "precious.json");
  writeFileSync(outsideFile, '{"keep":"untouched"}');

  const rt = tmp();
  mkdirSync(join(rt, "dist", "assets"), { recursive: true });
  const oldAsset = join(rt, "dist", "assets", "old-DeadBeef1.js");
  writeFileSync(oldAsset, "old-chunk");
  const ledgerPath = join(rt, DIST_OWNED_ASSETS_FILE);
  symlinkSync(outsideFile, ledgerPath);

  const pruned = pruneOldDistAssets(rt, ["dist/assets/app-A1b2C3d4.js"], { keepBuilds: 1, maxAgeMs: 0 });
  assert.deepEqual(pruned, [], "pruning must abort cleanly when ledger is a symlink");
  assert.equal(readFileSync(outsideFile, "utf8"), '{"keep":"untouched"}', "symlink target must never be overwritten");
  assert.equal(lstatSync(ledgerPath).isSymbolicLink(), true, "symlinked ledger must not be replaced");
  assert.equal(existsSync(oldAsset), true, "old asset must not be pruned when ledger update aborts");
  assert.equal(
    readdirSync(rt).some((name) => name.includes(".tmp-")),
    false,
    "no leftover temp ledger files after abort",
  );
});

test("idea-2975 P2 r3 M1: extractDistIndexAssetRefs ignores data-href and data-src attributes", () => {
  assert.deepEqual(
    extractDistIndexAssetRefs(
      '<a data-href="/assets/absent.svg" data-src="/assets/absent.png" href="/assets/real-Ab12Cd34.css">x</a><script src="/assets/app-Ef56Gh78.js"></script>',
    ),
    ["dist/assets/app-Ef56Gh78.js", "dist/assets/real-Ab12Cd34.css"],
  );

  const dir = makeRepo();
  const { runtime, env } = makeEnv();
  put(dir, "dist/assets/app-V1a2B3c4.js", "v1");
  put(
    dir,
    "dist/index.html",
    '<div data-href="/assets/absent.svg" data-src="/assets/absent.png"></div><script src="/assets/app-V1a2B3c4.js"></script>',
  );
  const res = syncRuntimeDir(dir, { env });
  assert.equal(res.synced, true, "data-href/data-src pointing to absent assets must not fail staged asset verification");
  assert.equal(existsSync(join(runtime, "dist", "index.html")), true);
});

test("idea-2975 P2 r4 H1: pruneOldDistAssets refuses symlinked .dist-asset-history.json and aborts cleanly", () => {
  const outside = tmp();
  const outsideFile = join(outside, "precious-history.json");
  writeFileSync(outsideFile, '{"keep":"untouched"}');

  const rt = tmp();
  mkdirSync(join(rt, "dist", "assets"), { recursive: true });
  const oldAsset = join(rt, "dist", "assets", "old-DeadBeef1.js");
  writeFileSync(oldAsset, "old-chunk");
  // Pre-seed owned-assets ledger so oldAsset would be pruned if history write did not abort.
  writeFileSync(
    join(rt, DIST_OWNED_ASSETS_FILE),
    JSON.stringify({ version: 1, updatedAt: new Date(0).toISOString(), assets: ["dist/assets/old-DeadBeef1.js"] }),
  );
  const histPath = join(rt, DIST_ASSET_HISTORY_FILE);
  symlinkSync(outsideFile, histPath);

  const pruned = pruneOldDistAssets(rt, ["dist/assets/app-A1b2C3d4.js"], { keepBuilds: 1, maxAgeMs: 0 });
  assert.deepEqual(pruned, [], "pruning must abort cleanly when .dist-asset-history.json is a symlink");
  assert.equal(readFileSync(outsideFile, "utf8"), '{"keep":"untouched"}', "symlink target must never be overwritten");
  assert.equal(lstatSync(histPath).isSymbolicLink(), true, "symlinked history file must not be replaced");
  assert.equal(existsSync(oldAsset), true, "old asset must not be pruned when history update aborts");
  assert.equal(
    readdirSync(rt).some((name) => name.includes(".tmp-")),
    false,
    "no leftover temp history files after abort",
  );
});

test("idea-2975 P2 r6 H1: content-hash-verified ledger prunes stale unchanged brand.svg, preserves locally replaced brand.svg and manual brand-20261220.svg", () => {
  const baseTime = Date.parse("2026-12-20T00:00:00Z");

  // Case 1: Stale UNCHANGED sync-owned dist/assets/brand.svg matches its recorded sha256 -> pruned cleanly.
  {
    const dir = makeRepo();
    const { runtime, env } = makeEnv();
    put(dir, "dist/assets/brand.svg", "<svg>v1-synced</svg>");
    put(dir, "dist/assets/app-H1a2B3c4.js", "v1");
    put(dir, "dist/index.html", '<script src="/assets/app-H1a2B3c4.js"></script>');
    assert.equal(syncRuntimeDir(dir, { env, distKeepBuilds: 1, distMaxAgeMs: 0, now: () => baseTime }).synced, true);

    const ledgerBefore = JSON.parse(readFileSync(join(runtime, DIST_OWNED_ASSETS_FILE), "utf8"));
    assert.equal(ledgerBefore.assets["dist/assets/brand.svg"], sha256("<svg>v1-synced</svg>"));

    // Manually place brand-20261220.svg (not in ledger).
    const manualBrand = join(runtime, "dist", "assets", "brand-20261220.svg");
    writeFileSync(manualBrand, "<svg>manual-brand</svg>");

    // Sync a newer build without brand.svg (aggressive prune: keepBuilds=1, maxAgeMs=0).
    rmSync(join(dir, "dist"), { recursive: true, force: true });
    put(dir, "dist/assets/app-H2a2B3c4.js", "v2");
    put(dir, "dist/index.html", '<script src="/assets/app-H2a2B3c4.js"></script>');
    const res = syncRuntimeDir(dir, { env, distKeepBuilds: 1, distMaxAgeMs: 0, now: () => baseTime + 60_000 });
    assert.equal(res.synced, true);
    assert.deepEqual(res.prunedDistAssets, ["dist/assets/app-H1a2B3c4.js", "dist/assets/brand.svg"]);
    assert.equal(existsSync(join(runtime, "dist", "assets", "brand.svg")), false, "stale unchanged sync-owned brand.svg must be pruned");
    assert.equal(existsSync(manualBrand), true, "manually placed brand-20261220.svg must NEVER be pruned");
  }

  // Case 2: Locally replaced dist/assets/brand.svg has a different sha256 -> NEVER pruned.
  {
    const dir = makeRepo();
    const { runtime, env } = makeEnv();
    put(dir, "dist/assets/brand.svg", "<svg>v1-synced</svg>");
    put(dir, "dist/assets/app-H1a2B3c4.js", "v1");
    put(dir, "dist/index.html", '<script src="/assets/app-H1a2B3c4.js"></script>');
    assert.equal(syncRuntimeDir(dir, { env, distKeepBuilds: 1, distMaxAgeMs: 0, now: () => baseTime }).synced, true);

    const ledgerBefore = JSON.parse(readFileSync(join(runtime, DIST_OWNED_ASSETS_FILE), "utf8"));
    assert.equal(ledgerBefore.assets["dist/assets/brand.svg"], sha256("<svg>v1-synced</svg>"));

    // Replace brand.svg locally in the live runtime.
    const liveBrand = join(runtime, "dist", "assets", "brand.svg");
    writeFileSync(liveBrand, "<svg>local-replacement</svg>");

    // Sync a newer build that no longer contains brand.svg (aggressive prune: keepBuilds=1, maxAgeMs=0).
    rmSync(join(dir, "dist"), { recursive: true, force: true });
    put(dir, "dist/assets/app-H2a2B3c4.js", "v2");
    put(dir, "dist/index.html", '<script src="/assets/app-H2a2B3c4.js"></script>');
    const res = syncRuntimeDir(dir, { env, distKeepBuilds: 1, distMaxAgeMs: 0, now: () => baseTime + 60_000 });
    assert.equal(res.synced, true);
    assert.deepEqual(res.prunedDistAssets, ["dist/assets/app-H1a2B3c4.js"]);
    assert.equal(existsSync(liveBrand), true, "locally replaced dist/assets/brand.svg must NEVER be deleted");
    assert.equal(readFileSync(liveBrand, "utf8"), "<svg>local-replacement</svg>");
  }

  // Case 3: Legacy v1 array ledger entries without hashes are preserved (never pruned until a sync records a SHA-256).
  {
    const rt = tmp();
    mkdirSync(join(rt, "dist", "assets"), { recursive: true });
    const legacyHashed = join(rt, "dist", "assets", "legacy-Ab12Cd34.js");
    const legacyUnhashed = join(rt, "dist", "assets", "legacy-brand.svg");
    const currentChunk = join(rt, "dist", "assets", "app-H9a2B3c4.js");
    writeFileSync(legacyHashed, "old-hashed");
    writeFileSync(legacyUnhashed, "<svg>legacy-unhashed</svg>");
    writeFileSync(currentChunk, "current");
    writeFileSync(
      join(rt, DIST_OWNED_ASSETS_FILE),
      JSON.stringify({ version: 1, assets: ["dist/assets/legacy-Ab12Cd34.js", "dist/assets/legacy-brand.svg"] }),
    );
    const pruned = pruneOldDistAssets(rt, ["dist/assets/app-H9a2B3c4.js"], { keepBuilds: 1, maxAgeMs: 0 });
    assert.deepEqual(pruned, []);
    assert.equal(existsSync(legacyHashed), true, "legacy hashless Vite-hashed asset must be preserved");
    assert.equal(existsSync(legacyUnhashed), true, "legacy hashless unhashed asset must be preserved");
  }
});

test("idea-2975 P2 r6 M1: build history deduplicates entire retained history (seeded [B, C, B] + D with keepBuilds=4 yields [D, B, C])", () => {
  const rt = tmp();
  mkdirSync(join(rt, "dist", "assets"), { recursive: true });
  const B = "dist/assets/app-Bb33Cc44.js";
  const C = "dist/assets/app-Cc55Dd66.js";
  const D = "dist/assets/app-Dd77Ee88.js";
  writeFileSync(join(rt, B), "b");
  writeFileSync(join(rt, C), "c");
  writeFileSync(join(rt, D), "d");

  // Seed .dist-asset-history.json with duplicate B: [B (newest), C, B (older)]
  const histPath = join(rt, DIST_ASSET_HISTORY_FILE);
  writeFileSync(
    histPath,
    JSON.stringify([
      { commit: "b-new", at: "2026-12-20T00:03:00.000Z", assets: [B] },
      { commit: "c-1", at: "2026-12-20T00:02:00.000Z", assets: [C] },
      { commit: "b-old", at: "2026-12-20T00:01:00.000Z", assets: [B] },
    ], null, 2),
  );

  const pruned = pruneOldDistAssets(rt, [D], {
    commit: "d-1",
    keepBuilds: 4,
    maxAgeMs: 0,
    now: () => Date.parse("2026-12-20T00:04:00.000Z"),
  });
  assert.deepEqual(pruned, []);

  const hist = JSON.parse(readFileSync(histPath, "utf8"));
  assert.deepEqual(
    hist.map((e) => ({ commit: e.commit, assets: e.assets })),
    [
      { commit: "d-1", assets: [D] },
      { commit: "b-new", assets: [B] },
      { commit: "c-1", assets: [C] },
    ],
  );
});

test("idea-2975 P2 r5 M1: build history deduplicates across full retained history (A -> B -> C -> B retains [B, C, A])", () => {
  const dir = makeRepo();
  const { runtime, env } = makeEnv();
  const baseTime = Date.parse("2026-12-20T00:00:00Z");

  const syncBuild = (hash, step) => {
    rmSync(join(dir, "dist"), { recursive: true, force: true });
    put(dir, `dist/assets/app-${hash}.js`, `build-${hash}`);
    put(dir, "dist/index.html", `<script src="/assets/app-${hash}.js"></script>`);
    const res = syncRuntimeDir(dir, {
      env,
      distKeepBuilds: 3,
      distMaxAgeMs: 0,
      now: () => baseTime + step * 60_000,
    });
    assert.equal(res.synced, true);
    return res;
  };

  const A = "Aa11Bb22";
  const B = "Bb33Cc44";
  const C = "Cc55Dd66";

  assert.deepEqual(syncBuild(A, 1).prunedDistAssets, []);
  assert.deepEqual(syncBuild(B, 2).prunedDistAssets, []);
  assert.deepEqual(syncBuild(C, 3).prunedDistAssets, []);
  // Re-syncing B (rollback/bounce) must move B to the front without duplicating it or evicting A.
  assert.deepEqual(syncBuild(B, 4).prunedDistAssets, []);

  const hist = JSON.parse(readFileSync(join(runtime, DIST_ASSET_HISTORY_FILE), "utf8"));
  assert.deepEqual(
    hist.map((e) => e.assets),
    [
      [`dist/assets/app-${B}.js`],
      [`dist/assets/app-${C}.js`],
      [`dist/assets/app-${A}.js`],
    ],
  );
  assert.equal(existsSync(join(runtime, "dist", "assets", `app-${A}.js`)), true, "build A must still be retained");
  assert.equal(existsSync(join(runtime, "dist", "assets", `app-${B}.js`)), true);
  assert.equal(existsSync(join(runtime, "dist", "assets", `app-${C}.js`)), true);
});

test("idea-2975 P2 r5 M2: byte-identical promotion shortcut does not skip chmod +x/-x changes", { skip: process.platform === "win32" }, () => {
  const dir = makeRepo();
  put(dir, "cli/tool.mjs", "#!/usr/bin/env node\nconsole.log('tool');\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "add non-exec tool");
  const { runtime, env } = makeEnv();

  assert.equal(syncRuntimeDir(dir, { env }).synced, true);
  const liveTool = join(runtime, "cli", "tool.mjs");
  assert.equal(lstatSync(liveTool).mode & 0o111, 0, "initial tool should be non-executable");

  // Flip +x in git with identical file bytes.
  git(dir, "update-index", "--chmod=+x", "cli/tool.mjs");
  git(dir, "commit", "-qm", "chmod +x tool");

  const promotedPlus = [];
  const resPlus = syncRuntimeDir(dir, {
    env,
    ops: {
      rename: (src, dst) => {
        promotedPlus.push(dst.replace(/\\/g, "/"));
        renameSync(src, dst);
      },
    },
  });
  assert.equal(resPlus.synced, true);
  assert.equal(promotedPlus.some((d) => d.endsWith("/cli/tool.mjs")), true, "chmod +x change must not be skipped");
  assert.notEqual(lstatSync(liveTool).mode & 0o111, 0, "live tool must now have executable bit set");

  // Flip -x in git with identical file bytes.
  git(dir, "update-index", "--chmod=-x", "cli/tool.mjs");
  git(dir, "commit", "-qm", "chmod -x tool");

  const promotedMinus = [];
  const resMinus = syncRuntimeDir(dir, {
    env,
    ops: {
      rename: (src, dst) => {
        promotedMinus.push(dst.replace(/\\/g, "/"));
        renameSync(src, dst);
      },
    },
  });
  assert.equal(resMinus.synced, true);
  assert.equal(promotedMinus.some((d) => d.endsWith("/cli/tool.mjs")), true, "chmod -x change must not be skipped");
  assert.equal(lstatSync(liveTool).mode & 0o111, 0, "live tool must now have executable bit cleared");
});
