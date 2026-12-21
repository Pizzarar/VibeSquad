// B1 (PLAN_TRY_FIRST_1221): try-state invariant tests. No code path writes into the original save dir.
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  TryStateError, assertOutsideSaveDir, canonical, containsRoot, forkState, hashStateDir, isAtOrUnder, listSnapshots,
  refersIntoRoot, restoreState, rootIdentity, snapshotState, verifySnapshot, verifyUnchanged,
} from "../server/try-state.mjs";

const MOD = fileURLToPath(new URL("../server/try-state.mjs", import.meta.url));
const SRC = readFileSync(MOD, "utf8");
const BASE = process.env.VS_TEST_TMPDIR ? join(process.env.VS_TEST_TMPDIR, "try-b1") : join(homedir(), ".cache", "vs-test-tmp", "try-b1");
mkdirSync(BASE, { recursive: true });

function fixture() {
  const root = mkdtempSync(join(BASE, "case-"));
  const save = join(root, "project", "saves");
  mkdirSync(join(save, "slots"), { recursive: true });
  writeFileSync(join(save, "profile.json"), JSON.stringify({ schema: 1, gold: 42, name: "aub" }));
  writeFileSync(join(save, "slots", "slot1.json"), JSON.stringify({ schema: 1, level: 3 }));
  writeFileSync(join(save, "settings.bin"), Buffer.from([0, 1, 2, 3, 255]));
  return { root, save, snaps: join(root, "try", "snapshots"), tries: join(root, "try", "forks"), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// v1 -> v2 schema change: profile.json migrates, slots are incompatible (kept as-is), settings.bin unchanged.
const v2migrate = (path, buf) => {
  if (path === "profile.json") {
    const v1 = JSON.parse(buf.toString());
    return { status: "migrated", data: Buffer.from(JSON.stringify({ schema: 2, wallet: { gold: v1.gold }, name: v1.name })) };
  }
  if (path.startsWith("slots/")) return { status: "incompatible", note: "slot schema 1 has no v2 reader" };
  return { status: "same" };
};

test("fail-before: naive restore (copy v2 fork over v1 save) changes the original; restoreState keeps it byte-identical", () => {
  const f = fixture();
  try {
    const h0 = hashStateDir(f.save).digest;
    const snap = snapshotState({ saveDir: f.save, snapshotRoot: f.snaps, label: "v1" });
    const { stateDir } = forkState({ snapshotDir: snap.dir, tryRoot: f.tries, saveDir: f.save });
    // The composition (v2) plays in the fork and rewrites its saves in the new schema.
    writeFileSync(join(stateDir, "profile.json"), JSON.stringify({ schema: 2, wallet: { gold: 99 } }));
    writeFileSync(join(stateDir, "slots", "slot1.json"), JSON.stringify({ schema: 2, lvl: 7 }));

    // Baseline (what happens without B1): copying back clobbers v1.
    const naive = join(f.root, "naive-copy");
    cpSync(f.save, naive, { recursive: true });
    cpSync(stateDir, naive, { recursive: true, force: true });
    assert.notEqual(hashStateDir(naive).digest, h0, "naive overwrite must change the save (the bug B1 prevents)");

    const r = restoreState({ saveDir: f.save, forkDir: join(f.tries, `${snap.id}-fork`), label: "v2", migrate: v2migrate });
    assert.equal(hashStateDir(f.save).digest, h0, "original byte-identical by hash");
    assert.equal(r.originalUnchanged, true);
    assert.equal(r.originalDigest, h0);
    assert.equal(r.status, "not equivalent");
    assert.deepEqual(r.reasons.map((x) => [x.path, x.status]), [["slots/slot1.json", "incompatible"]]);
    // Incompatible progress kept as a parallel save beside the original.
    assert.equal(r.parallelSaveDir, join(f.root, "project", "saves.try-v2-1"));
    assert.deepEqual(JSON.parse(readFileSync(join(r.parallelSaveDir, "slots", "slot1.json"), "utf8")), { schema: 2, lvl: 7 });
    assert.equal(JSON.parse(readFileSync(join(r.parallelSaveDir, "profile.json"), "utf8")).schema, 2);
    assert.ok(existsSync(`${r.parallelSaveDir}.try-state.json`));
    assert.equal(JSON.parse(readFileSync(`${r.parallelSaveDir}.try-state.json`, "utf8")).status, "not equivalent");
  } finally { f.cleanup(); }
});

test("equivalent round trip: full migration reports equivalent; repeat restore never overwrites the earlier parallel save", () => {
  const f = fixture();
  try {
    const h0 = hashStateDir(f.save).digest;
    const snap = snapshotState({ saveDir: f.save, snapshotRoot: f.snaps });
    assert.ok(verifySnapshot(snap.dir));
    assert.equal(snap.manifest.digest, h0);
    assert.deepEqual(listSnapshots(f.snaps).map((s) => s.id), [snap.id]);
    const { forkDir, stateDir } = forkState({ snapshotDir: snap.dir, tryRoot: f.tries, saveDir: f.save });
    assert.equal(hashStateDir(stateDir).digest, h0, "fork starts identical");
    const r1 = restoreState({ saveDir: f.save, forkDir });
    assert.equal(r1.status, "equivalent");
    assert.equal(r1.equivalent, true);
    assert.equal(hashStateDir(r1.parallelSaveDir).digest, h0);
    const firstBytes = hashStateDir(r1.parallelSaveDir).digest;
    writeFileSync(join(stateDir, "profile.json"), "changed");
    const r2 = restoreState({ saveDir: f.save, forkDir });
    assert.notEqual(r2.parallelSaveDir, r1.parallelSaveDir);
    assert.equal(hashStateDir(r1.parallelSaveDir).digest, firstBytes, "earlier parallel save untouched");
    assert.ok(verifyUnchanged(f.save, h0));
  } finally { f.cleanup(); }
});

test("partial migration and dropped files say not equivalent with per-file reasons", () => {
  const f = fixture();
  try {
    const snap = snapshotState({ saveDir: f.save, snapshotRoot: f.snaps });
    const { forkDir } = forkState({ snapshotDir: snap.dir, tryRoot: f.tries, saveDir: f.save });
    const r = restoreState({
      saveDir: f.save, forkDir, label: "p",
      migrate: (p) => (p === "profile.json" ? { status: "partial", note: "name field lost" } : p === "settings.bin" ? { status: "dropped", note: "obsolete" } : null),
    });
    assert.equal(r.status, "not equivalent");
    assert.deepEqual(r.reasons.map((x) => [x.path, x.status, x.note]), [["profile.json", "partial", "name field lost"], ["settings.bin", "dropped", "obsolete"]]);
    assert.ok(!existsSync(join(r.parallelSaveDir, "settings.bin")));
    assert.ok(existsSync(join(r.parallelSaveDir, "profile.json")));
  } finally { f.cleanup(); }
});

test("targets at, inside, containing, or symlinked into the save dir are refused and nothing is written", () => {
  const f = fixture();
  try {
    const h0 = hashStateDir(f.save).digest;
    const link = join(f.root, "sneaky");
    symlinkSync(f.save, link);
    for (const bad of [f.save, join(f.save, "snaps"), join(f.root, "project"), join(link, "x")]) {
      assert.throws(() => snapshotState({ saveDir: f.save, snapshotRoot: bad }), (e) => e instanceof TryStateError && e.code === "WRITE_INTO_ORIGINAL", bad);
    }
    const snap = snapshotState({ saveDir: f.save, snapshotRoot: f.snaps });
    assert.throws(() => forkState({ snapshotDir: snap.dir, tryRoot: join(f.save, "fork"), saveDir: f.save }), { code: "WRITE_INTO_ORIGINAL" });
    const { forkDir } = forkState({ snapshotDir: snap.dir, tryRoot: f.tries, saveDir: f.save });
    assert.throws(() => restoreState({ saveDir: f.save, forkDir, targetRoot: join(link, "restore") }), { code: "WRITE_INTO_ORIGINAL" });
    assert.throws(() => restoreState({ saveDir: f.save, forkDir: f.save }), { code: "WRITE_INTO_ORIGINAL" });
    assert.throws(() => assertOutsideSaveDir(f.save, join(f.save, "a", "b")), { code: "WRITE_INTO_ORIGINAL" });
    assert.equal(hashStateDir(f.save).digest, h0);
    assert.deepEqual(readdirSync(f.save).sort(), ["profile.json", "settings.bin", "slots"]);
  } finally { f.cleanup(); }
});

test("crash mid-copy (in-process throw) leaves original intact and no committed or partial snapshot", () => {
  const f = fixture();
  try {
    const h0 = hashStateDir(f.save).digest;
    assert.throws(() => snapshotState({ saveDir: f.save, snapshotRoot: f.snaps, onFile: ({ index }) => { if (index === 1) throw new Error("boom"); } }), /boom/);
    assert.equal(hashStateDir(f.save).digest, h0);
    assert.deepEqual(listSnapshots(f.snaps), []);
    assert.deepEqual(readdirSync(f.snaps), [], "staging cleaned up");
    const snap = snapshotState({ saveDir: f.save, snapshotRoot: f.snaps });
    const { forkDir } = forkState({ snapshotDir: snap.dir, tryRoot: f.tries, saveDir: f.save });
    assert.throws(() => restoreState({ saveDir: f.save, forkDir, onFile: ({ index }) => { if (index === 1) throw new Error("boom2"); } }), /boom2/);
    assert.equal(hashStateDir(f.save).digest, h0);
    assert.deepEqual(readdirSync(join(f.root, "project")).sort(), ["saves"], "no parallel save committed, no staging left");
  } finally { f.cleanup(); }
});

test("hard crash (SIGKILL mid-copy) leaves original intact; leftover staging is ignored", () => {
  const f = fixture();
  try {
    const h0 = hashStateDir(f.save).digest;
    const script = `import { snapshotState } from ${JSON.stringify(MOD)};
      snapshotState({ saveDir: process.argv[1], snapshotRoot: process.argv[2], onFile: ({ index }) => { if (index === 1) process.kill(process.pid, "SIGKILL"); } });`;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script, f.save, f.snaps], { encoding: "utf8" });
    assert.equal(res.signal, "SIGKILL", res.stderr);
    assert.equal(hashStateDir(f.save).digest, h0, "original intact after crash");
    assert.ok(readdirSync(f.snaps).some((n) => n.startsWith(".partial-")), "crash left only staging");
    assert.deepEqual(listSnapshots(f.snaps), [], "no committed snapshot from the crashed run");
    const ok = snapshotState({ saveDir: f.save, snapshotRoot: f.snaps });
    assert.deepEqual(listSnapshots(f.snaps).map((s) => s.id), [ok.id]);
  } finally { f.cleanup(); }
});

test("corrupted snapshot is refused on fork; symlinks in the save dir are skipped, not followed", () => {
  const f = fixture();
  try {
    const outside = join(f.root, "outside.txt");
    writeFileSync(outside, "secret");
    symlinkSync(outside, join(f.save, "link.txt"));
    const h0 = hashStateDir(f.save).digest;
    const snap = snapshotState({ saveDir: f.save, snapshotRoot: f.snaps });
    assert.deepEqual(snap.manifest.skipped, [{ path: "link.txt", reason: "symlink" }]);
    assert.ok(!existsSync(join(snap.dir, "data", "link.txt")));
    const { forkDir } = forkState({ snapshotDir: snap.dir, tryRoot: f.tries, saveDir: f.save });
    symlinkSync(outside, join(forkDir, "data", "link.txt"));
    const r = restoreState({ saveDir: f.save, forkDir });
    assert.equal(r.status, "not equivalent");
    assert.deepEqual(r.reasons, [{ path: "link.txt", status: "skipped", note: "symlink" }]);
    writeFileSync(join(snap.dir, "data", "profile.json"), "tampered");
    assert.equal(verifySnapshot(snap.dir), false);
    assert.throws(() => forkState({ snapshotDir: snap.dir, tryRoot: join(f.root, "t2"), saveDir: f.save }), { code: "SNAPSHOT_CORRUPT" });
    assert.equal(hashStateDir(f.save).digest, h0);
  } finally { f.cleanup(); }
});

test("missing save dir errors cleanly", () => {
  const f = fixture();
  try {
    assert.throws(() => snapshotState({ saveDir: join(f.root, "nope"), snapshotRoot: f.snaps }), { code: "NO_STATE_DIR" });
  } finally { f.cleanup(); }
});

test("static: every fs write in try-state.mjs goes through the save-dir guard", () => {
  const guardStart = SRC.indexOf("function makeGuard(");
  const guardEnd = SRC.indexOf("\n}\n", guardStart);
  const outside = SRC.slice(0, guardStart) + SRC.slice(guardEnd);
  for (const fn of ["writeFileSync(", "renameSync(", "rmSync(", "mkdirSync(", "cpSync(", "copyFileSync(", "appendFileSync(", "unlinkSync(", "symlinkSync(", "createWriteStream(", "linkSync(", "rmdirSync(", "writeSync(", "openSync("]) {
    assert.equal(outside.includes(fn), false, `${fn} used outside makeGuard`);
  }
});

// ---- Tier A review rn-06b1b7708ce5 round 2: one fail-before test per finding ----

test("H1: a descendant whose first component starts with `..` (save/..snaps) is refused", () => {
  const f = fixture();
  try {
    const h0 = hashStateDir(f.save).digest;
    assert.throws(() => assertOutsideSaveDir(f.save, join(f.save, "..snaps")), { code: "WRITE_INTO_ORIGINAL" });
    assert.throws(() => snapshotState({ saveDir: f.save, snapshotRoot: join(f.save, "..snaps") }), { code: "WRITE_INTO_ORIGINAL" });
    assert.deepEqual(readdirSync(f.save).sort(), ["profile.json", "settings.bin", "slots"]);
    assert.equal(hashStateDir(f.save).digest, h0);
    // Siblings that merely share a prefix are fine.
    assert.doesNotThrow(() => assertOutsideSaveDir(f.save, `${f.save}..x`));
  } finally { f.cleanup(); }
});

test("H1: a symlink swapped in after verification cannot redirect the write (op bound to the verified dir)", { skip: process.platform !== "linux" }, () => {
  const f = fixture();
  try {
    const h0 = hashStateDir(f.save).digest;
    let swapped = false;
    const beforeMutate = (op, p) => {
      if (swapped || op !== "write" || basename(p) !== "slot1.json" || !p.includes(".partial-")) return;
      const slots = join(p, "..");
      renameSync(slots, `${slots}-moved`);
      symlinkSync(f.save, slots); // a path-based write would now land in save/slot1.json
      swapped = true;
    };
    assert.throws(() => snapshotState({ saveDir: f.save, snapshotRoot: f.snaps, testHooks: { beforeMutate } }), { code: "SOURCE_CHANGED" });
    assert.equal(swapped, true, "race seam reached between verification and mutation");
    assert.ok(!existsSync(join(f.save, "slot1.json")), "write did not follow the swapped-in symlink");
    assert.equal(hashStateDir(f.save).digest, h0);
    assert.deepEqual(readdirSync(f.snaps), [], "own staging cleaned");
  } finally { f.cleanup(); }
});

test("H2: failed restore with explicit target root removes only its own staging dir, never an ancestor of the save", () => {
  const f = fixture();
  try {
    const root = join(f.root, "restores");
    const save = join(root, ".partial-old", "saves");
    mkdirSync(join(root, ".partial-other"), { recursive: true });
    cpSync(f.save, save, { recursive: true });
    const h0 = hashStateDir(save).digest;
    const snap = snapshotState({ saveDir: save, snapshotRoot: f.snaps });
    const { forkDir } = forkState({ snapshotDir: snap.dir, tryRoot: f.tries, saveDir: save });
    assert.throws(() => restoreState({ saveDir: save, forkDir, targetRoot: root, onFile: () => { throw new Error("boom"); } }), /boom/);
    assert.ok(existsSync(save), "original save survives");
    assert.equal(hashStateDir(save).digest, h0);
    assert.deepEqual(readdirSync(root).sort(), [".partial-old", ".partial-other"], "unrelated partial dir kept, own staging gone");
  } finally { f.cleanup(); }
});

test("H3: fork copies the verified inventory, refusing a manifest whose file list escapes", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.root, "loot.txt"), "outside");
    const snap = snapshotState({ saveDir: f.save, snapshotRoot: f.snaps });
    const mp = join(snap.dir, "try-state-manifest.json");
    const m = JSON.parse(readFileSync(mp, "utf8"));
    m.files.push({ path: "../../../../loot.txt", size: 7, sha256: "x" }); // digest left intact
    writeFileSync(mp, JSON.stringify(m));
    const tryRoot = join(f.tries, "deep");
    assert.throws(() => forkState({ snapshotDir: snap.dir, tryRoot, saveDir: f.save }), { code: "SNAPSHOT_CORRUPT" });
    assert.ok(!existsSync(join(f.root, "try", "loot.txt")), "no write outside the fork");
    assert.equal(verifySnapshot(snap.dir), false);
  } finally { f.cleanup(); }
});

test("H3: fork refuses a manifest ID that would escape the try root", () => {
  const f = fixture();
  try {
    const snap = snapshotState({ saveDir: f.save, snapshotRoot: f.snaps });
    const mp = join(snap.dir, "try-state-manifest.json");
    const m = JSON.parse(readFileSync(mp, "utf8"));
    m.id = "../../escaped";
    writeFileSync(mp, JSON.stringify(m));
    assert.throws(() => forkState({ snapshotDir: snap.dir, tryRoot: f.tries, saveDir: f.save }), { code: "BAD_MANIFEST" });
    assert.ok(!existsSync(join(f.root, "escaped-fork")));
    assert.deepEqual(listSnapshots(f.snaps), [], "invalid manifest is not listed");
  } finally { f.cleanup(); }
});

test("H4: a hard link pre-placed at the report path is never written through", () => {
  const f = fixture();
  try {
    const h0 = hashStateDir(f.save).digest;
    const orig = readFileSync(join(f.save, "profile.json"), "utf8");
    const snap = snapshotState({ saveDir: f.save, snapshotRoot: f.snaps });
    const { forkDir } = forkState({ snapshotDir: snap.dir, tryRoot: f.tries, saveDir: f.save });
    const trap = join(f.root, "project", "saves.try-h4-1.try-state.json");
    linkSync(join(f.save, "profile.json"), trap);
    const r = restoreState({ saveDir: f.save, forkDir, label: "h4" });
    assert.equal(hashStateDir(f.save).digest, h0, "original byte-identical");
    assert.equal(readFileSync(trap, "utf8"), orig);
    assert.equal(r.parallelSaveDir, join(f.root, "project", "saves.try-h4-2"));
    assert.equal(JSON.parse(readFileSync(`${r.parallelSaveDir}.try-state.json`, "utf8")).status, "equivalent");
  } finally { f.cleanup(); }
});

test("M1: a parallel save that appears mid-copy (before the free-name scan) is skipped, never replaced; restore takes the next free name", () => {
  const f = fixture();
  try {
    const snap = snapshotState({ saveDir: f.save, snapshotRoot: f.snaps });
    const { forkDir } = forkState({ snapshotDir: snap.dir, tryRoot: f.tries, saveDir: f.save });
    const theirs = join(f.root, "project", "saves.try-m1-1");
    const r = restoreState({ saveDir: f.save, forkDir, label: "m1", onFile: ({ index }) => {
      if (index === 0) { mkdirSync(theirs); writeFileSync(join(theirs, "mine.txt"), "theirs"); }
    } });
    assert.equal(r.parallelSaveDir, join(f.root, "project", "saves.try-m1-2"));
    assert.deepEqual(readdirSync(theirs), ["mine.txt"]);
    assert.equal(readFileSync(join(theirs, "mine.txt"), "utf8"), "theirs");
  } finally { f.cleanup(); }
});

test("M2: original changing during restore publishes nothing (no save without an equivalence result)", () => {
  const f = fixture();
  try {
    const snap = snapshotState({ saveDir: f.save, snapshotRoot: f.snaps });
    const { forkDir } = forkState({ snapshotDir: snap.dir, tryRoot: f.tries, saveDir: f.save });
    assert.throws(() => restoreState({ saveDir: f.save, forkDir, onFile: ({ index }) => {
      if (index === 2) writeFileSync(join(f.save, "profile.json"), "the game wrote meanwhile");
    } }), { code: "ORIGINAL_CHANGED" });
    assert.deepEqual(readdirSync(join(f.root, "project")).sort(), ["saves"]);
  } finally { f.cleanup(); }
});

test("M2: hard crash at dir publication leaves the report already written and no populated save without one", () => {
  const f = fixture();
  try {
    const snap = snapshotState({ saveDir: f.save, snapshotRoot: f.snaps });
    const { forkDir } = forkState({ snapshotDir: snap.dir, tryRoot: f.tries, saveDir: f.save });
    const script = `import { restoreState } from ${JSON.stringify(MOD)};
      restoreState({ saveDir: process.argv[1], forkDir: process.argv[2], label: "k",
        testHooks: { beforeMutate: (op) => { if (op === "rename") process.kill(process.pid, "SIGKILL"); } } });`;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script, f.save, forkDir], { encoding: "utf8" });
    assert.equal(res.signal, "SIGKILL", res.stderr);
    const proj = join(f.root, "project");
    const report = join(proj, "saves.try-k-1.try-state.json");
    assert.ok(existsSync(report), "report published before the save");
    const dir = join(proj, "saves.try-k-1");
    if (existsSync(dir)) assert.deepEqual(readdirSync(dir), [], "only an empty claim may exist");
  } finally { f.cleanup(); }
});

test("M3: entries the snapshot skipped carry through fork; restore never reports equivalent after omissions", () => {
  const f = fixture();
  try {
    const outside = join(f.root, "outside.txt");
    writeFileSync(outside, "secret");
    symlinkSync(outside, join(f.save, "link.txt"));
    const snap = snapshotState({ saveDir: f.save, snapshotRoot: f.snaps });
    const { forkDir, manifest } = forkState({ snapshotDir: snap.dir, tryRoot: f.tries, saveDir: f.save });
    assert.deepEqual(manifest.skipped, [{ path: "link.txt", reason: "symlink" }]);
    const r = restoreState({ saveDir: f.save, forkDir });
    assert.equal(r.equivalent, false);
    assert.equal(r.status, "not equivalent");
    assert.deepEqual(r.reasons, [{ path: "link.txt", status: "skipped", note: "symlink" }]);
  } finally { f.cleanup(); }
});

// ---- Tier A review rn-876eda42df31: one fail-before test per finding ----

test("H1 (rn-876): save path `link/../save` is canonicalized in fs order; the guard protects the dir actually read", () => {
  const f = fixture();
  try {
    // fs order: project/lnk -> real/deep, so `project/lnk/../saves` is real/saves (lexically it would be project/saves).
    const real = join(f.root, "real");
    mkdirSync(join(real, "deep"), { recursive: true });
    cpSync(f.save, join(real, "saves"), { recursive: true });
    symlinkSync(join(real, "deep"), join(f.root, "project", "lnk"));
    const trueSave = join(real, "saves");
    const h0 = hashStateDir(trueSave).digest;
    const decoy0 = hashStateDir(f.save).digest;
    const viaLink = join(f.root, "project", "lnk") + "/../saves";
    // Snapshot root inside the true save: must be refused.
    assert.throws(() => snapshotState({ saveDir: viaLink, snapshotRoot: join(trueSave, "snaps") }), { code: "WRITE_INTO_ORIGINAL" });
    assert.throws(() => assertOutsideSaveDir(viaLink, join(trueSave, "x")), { code: "WRITE_INTO_ORIGINAL" });
    // A target root spelled through the symlink + `..` that lands in the true save is refused too.
    assert.throws(() => snapshotState({ saveDir: trueSave, snapshotRoot: `${viaLink}/snaps` }), { code: "WRITE_INTO_ORIGINAL" });
    assert.deepEqual(readdirSync(trueSave).sort(), ["profile.json", "settings.bin", "slots"], "original save untouched");
    assert.equal(hashStateDir(trueSave).digest, h0);
    // Default restore target sits beside the *true* save, not beside the lexical decoy.
    const snap = snapshotState({ saveDir: viaLink, snapshotRoot: f.snaps });
    assert.equal(snap.manifest.source, trueSave);
    const { forkDir } = forkState({ snapshotDir: snap.dir, tryRoot: f.tries, saveDir: viaLink });
    const r = restoreState({ saveDir: viaLink, forkDir, label: "lnk" });
    assert.equal(r.parallelSaveDir, join(real, "saves.try-lnk-1"));
    assert.equal(hashStateDir(trueSave).digest, h0);
    assert.equal(hashStateDir(f.save).digest, decoy0);
    // A path that continues with `..` past a not-yet-existing component is refused (fs would ENOENT).
    assert.throws(() => snapshotState({ saveDir: trueSave, snapshotRoot: join(f.root, "nope") + "/../snaps2" }), { code: "BAD_PATH" });
    symlinkSync(join(f.root, "gone"), join(f.root, "dangling"));
    assert.throws(() => assertOutsideSaveDir(trueSave, join(f.root, "dangling", "x")), { code: "BAD_PATH" });
  } finally { f.cleanup(); }
});

test("M1 (rn-876): empty directories survive snapshot -> fork -> restore and count toward equivalence", () => {
  const f = fixture();
  try {
    mkdirSync(join(f.save, "empty", "nested"), { recursive: true });
    mkdirSync(join(f.save, "slots", "blank"));
    const h0 = hashStateDir(f.save).digest;
    const snap = snapshotState({ saveDir: f.save, snapshotRoot: f.snaps });
    assert.ok(existsSync(join(snap.dir, "data", "empty", "nested")));
    assert.ok(verifySnapshot(snap.dir));
    const { forkDir, stateDir } = forkState({ snapshotDir: snap.dir, tryRoot: f.tries, saveDir: f.save });
    assert.equal(hashStateDir(stateDir).digest, h0);
    const r = restoreState({ saveDir: f.save, forkDir, label: "e" });
    assert.equal(r.status, "equivalent");
    assert.ok(existsSync(join(r.parallelSaveDir, "empty", "nested")));
    assert.ok(existsSync(join(r.parallelSaveDir, "slots", "blank")));
    assert.equal(hashStateDir(r.parallelSaveDir).digest, h0);
    // An empty dir differs from no dir: removing it from the snapshot data is detected.
    rmSync(join(snap.dir, "data", "empty", "nested"), { recursive: true });
    assert.equal(verifySnapshot(snap.dir), false);
  } finally { f.cleanup(); }
});

const POSIX_CLAIM = { skip: process.platform === "win32" ? "win32 publishes by lexists+rename, not the POSIX exclusive mkdir claim these seams race (server/try-state.mjs CLAIM_PUBLISH)" : false };

test("L1 (rn-876): a dir appearing between the free-name check and the exclusive claim is never replaced", POSIX_CLAIM, () => {
  const f = fixture();
  try {
    const snap = snapshotState({ saveDir: f.save, snapshotRoot: f.snaps });
    const { forkDir } = forkState({ snapshotDir: snap.dir, tryRoot: f.tries, saveDir: f.save });
    const theirs = join(f.root, "project", "saves.try-l1-1");
    let raced = false;
    const beforeMutate = (op, p) => {
      if (raced || op !== "mkdir" || p !== theirs) return;
      mkdirSync(theirs); writeFileSync(join(theirs, "mine.txt"), "theirs"); // lands right before the claim mkdir
      raced = true;
    };
    const r = restoreState({ saveDir: f.save, forkDir, label: "l1", testHooks: { beforeMutate } });
    assert.equal(raced, true, "race seam hit at the exclusive claim");
    assert.equal(r.parallelSaveDir, join(f.root, "project", "saves.try-l1-2"));
    assert.deepEqual(readdirSync(theirs), ["mine.txt"]);
    assert.equal(readFileSync(join(theirs, "mine.txt"), "utf8"), "theirs");
    assert.ok(!existsSync(`${theirs}.try-state.json`), "report for the lost name withdrawn");
  } finally { f.cleanup(); }
});

test("L1 (rn-876): content appearing in our empty claim before rename is never replaced", POSIX_CLAIM, () => {
  const f = fixture();
  try {
    const snap = snapshotState({ saveDir: f.save, snapshotRoot: f.snaps });
    const { forkDir } = forkState({ snapshotDir: snap.dir, tryRoot: f.tries, saveDir: f.save });
    const claim = join(f.root, "project", "saves.try-l1b-1");
    let raced = false;
    const beforeMutate = (op) => {
      if (raced || op !== "rename" || !existsSync(claim)) return;
      writeFileSync(join(claim, "mine.txt"), "theirs");
      raced = true;
    };
    const r = restoreState({ saveDir: f.save, forkDir, label: "l1b", testHooks: { beforeMutate } });
    assert.equal(raced, true);
    assert.equal(r.parallelSaveDir, join(f.root, "project", "saves.try-l1b-2"));
    assert.deepEqual(readdirSync(claim), ["mine.txt"]);
  } finally { f.cleanup(); }
});

test("H1 (rn-85b): a stored link target with a nested symlink then `..` is canonicalized as the OS resolves it", { skip: process.platform === "win32" ? "relative dir symlinks need SeCreateSymbolicLinkPrivilege on win32" : false }, () => {
  const f = fixture();
  try {
    // inner -> project/x, so the kernel reads `inner/../saves` as project/saves (the original).
    // A lexical join collapses it to <root>/saves: a decoy the guard would protect instead.
    mkdirSync(join(f.root, "project", "x"));
    mkdirSync(join(f.root, "saves"));
    writeFileSync(join(f.root, "saves", "decoy.json"), "{}");
    symlinkSync(join(f.root, "project", "x"), join(f.root, "inner"));
    const link = join(f.root, "savelink");
    symlinkSync("inner/../saves", link);
    assert.equal(realpathSync.native(link), f.save, "fixture: OS resolves the link to the original");
    assert.equal(canonical(link), f.save, "guard root matches the OS path");
    assert.equal(canonical(join(link, "snaps")), join(f.save, "snaps"));
    const h0 = hashStateDir(f.save).digest;
    const before = readdirSync(f.save).sort();
    assert.throws(() => assertOutsideSaveDir(link, join(f.save, "snaps")), { code: "WRITE_INTO_ORIGINAL" });
    assert.throws(() => snapshotState({ saveDir: link, snapshotRoot: join(f.save, "snaps") }), { code: "WRITE_INTO_ORIGINAL" });
    assert.equal(hashStateDir(f.save).digest, h0, "original byte-identical");
    assert.deepEqual(readdirSync(f.save).sort(), before, "nothing created in the original");
    // And a legit snapshot through the link reads the original, not the decoy.
    const snap = snapshotState({ saveDir: link, snapshotRoot: f.snaps });
    assert.equal(snap.manifest.source, f.save);
    assert.ok(!existsSync(join(snap.dir, "data", "decoy.json")));
    assert.equal(hashStateDir(f.save).digest, h0);
  } finally { f.cleanup(); }
});

// ---- Tier A review rn-caefca1c339a: containment by (dev, ino), not path spelling ----

test("identity (rn-cae): a symlink alias of the save root is caught without any path canonicalization", { skip: process.platform === "win32" ? "dir symlinks need SeCreateSymbolicLinkPrivilege on win32" : false }, () => {
  const f = fixture();
  try {
    const R = rootIdentity(f.save);
    assert.equal(R.byPath, false, "posix fs reports real inodes");
    const alias = join(f.root, "alias");
    symlinkSync(f.save, alias);
    const parentAlias = join(f.root, "palias");
    symlinkSync(join(f.root, "project"), parentAlias);
    // A string compare on the raw spelling misses all of these; identity does not.
    assert.equal(isAtOrUnder(join(alias, "x", "y"), f.save), false, "fixture: string compare is fooled");
    assert.equal(refersIntoRoot(R, join(alias, "x", "y")), true);
    assert.equal(refersIntoRoot(R, alias), true);
    assert.equal(refersIntoRoot(R, join(parentAlias, "saves", "slots")), true);
    assert.equal(containsRoot(R, parentAlias), true, "alias of an ancestor contains the root");
    assert.equal(refersIntoRoot(R, join(f.root, "project", "other")), false);
    assert.equal(refersIntoRoot(R, `${f.save}..x`), false);
    assert.equal(containsRoot(R, join(f.root, "try")), false);
  } finally { f.cleanup(); }
});

const canBind = process.platform === "linux" && spawnSync("unshare", ["-rm", "true"]).status === 0;
test("identity (rn-cae): a bind-mount alias of the save root is refused (no symlink to resolve)", { skip: canBind ? false : "needs unprivileged user+mount namespaces (unshare -rm)" }, () => {
  const f = fixture();
  try {
    const h0 = hashStateDir(f.save).digest;
    const alias = join(f.root, "bind");
    mkdirSync(alias);
    const code = `
      const m = await import(${JSON.stringify(MOD)});
      const { realpathSync } = await import("node:fs");
      if (realpathSync.native(${JSON.stringify(alias)}) !== ${JSON.stringify(alias)}) throw new Error("fixture: bind is not a symlink");
      try { m.snapshotState({ saveDir: ${JSON.stringify(f.save)}, snapshotRoot: ${JSON.stringify(join(alias, "snaps"))} }); console.log("WROTE"); }
      catch (e) { console.log(e.code); }`;
    const r = spawnSync("unshare", ["-rm", "sh", "-c", `mount --bind "$1" "$2" && exec "$3" --input-type=module -e "$4"`, "sh", f.save, alias, process.execPath, code], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), "WRITE_INTO_ORIGINAL");
    assert.equal(hashStateDir(f.save).digest, h0);
    assert.deepEqual(readdirSync(f.save).sort(), ["profile.json", "settings.bin", "slots"]);
  } finally { f.cleanup(); }
});

test("identity (rn-cae): ino-0 fallback compares native-realpath'd paths as whole components", () => {
  const f = fixture();
  try {
    const R = { ...rootIdentity(f.save), id: null, byPath: true };
    assert.equal(refersIntoRoot(R, join(f.save, "new", "deep")), true, "missing tail under the root");
    assert.equal(refersIntoRoot(R, join(f.save, "..snaps")), true);
    assert.equal(refersIntoRoot(R, `${f.save}..x`), false);
    assert.equal(containsRoot(R, join(f.root, "project")), true);
    assert.equal(containsRoot(R, join(f.root, "try")), false);
    assert.equal(rootIdentity(join(f.root, "nope")).byPath, true, "missing root falls back to paths");
  } finally { f.cleanup(); }
});

test("UNC (rn-cae): canonical keeps a share root instead of reading it as the drive root", { skip: process.platform !== "win32" ? "UNC paths are win32-only" : false }, () => {
  const share = `\\\\localhost\\${process.env.SystemDrive?.[0] ?? "C"}$\\Windows`;
  assert.match(canonical(share).toLowerCase(), /windows$/);
  assert.ok(canonical(share).startsWith("\\\\"), "stays a UNC path");
});
