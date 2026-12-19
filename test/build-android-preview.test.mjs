import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { ANDROID_TARGETS, assertPreviewOutDir, parseBuildArgs, planBuild } from "../server/build-android.mjs";

const base = process.env.TMPDIR || join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(base, { recursive: true });
const work = mkdtempSync(join(base, "bapk-"));
after(() => rmSync(work, { recursive: true, force: true }));
const scratchRoot = join(work, "scratch");
mkdirSync(join(scratchRoot, "proj", "unit"), { recursive: true });
const OUT = join(scratchRoot, "proj", "unit", "out");
const TAURI = "/x/tauri.js";
const plan = (argv) => planBuild(argv, { rootDir: "/repo", tauriCliJs: TAURI, scratchRoot, nodeExe: "node" });

describe("parseBuildArgs", () => {
  test("release flags unchanged", () => {
    assert.deepEqual(parseBuildArgs([]), { pinFirst: false, sideload: false, unsigned: false, preview: false, target: undefined, out: undefined });
    assert.equal(parseBuildArgs(["--debug"]).sideload, true);
    assert.equal(parseBuildArgs(["--sideload"]).sideload, true);
    assert.equal(parseBuildArgs(["--pin-first"]).pinFirst, true);
    assert.equal(parseBuildArgs(["--unsigned"]).unsigned, true);
  });
  test("preview parses --target/--out in both forms; default target aarch64", () => {
    assert.equal(parseBuildArgs(["--preview", "--out", "/a"]).target, "aarch64");
    const o = parseBuildArgs(["--preview", "--target=x86_64", "--out=/a"]);
    assert.equal(o.target, "x86_64");
    assert.equal(o.out, "/a");
  });
  test("rejects bad target, preview+sideload, preview without out, x86_64 without preview, out without preview", () => {
    assert.throws(() => parseBuildArgs(["--preview", "--target", "arm", "--out", "/a"]), /--target must be/);
    assert.throws(() => parseBuildArgs(["--preview", "--sideload", "--out", "/a"]), /cannot be combined/);
    assert.throws(() => parseBuildArgs(["--preview", "--debug", "--out", "/a"]), /cannot be combined/);
    assert.throws(() => parseBuildArgs(["--preview", "--unsigned", "--out", "/a"]), /cannot be combined/);
    assert.throws(() => parseBuildArgs(["--preview", "--pin-first", "--out", "/a"]), /cannot be combined/);
    assert.throws(() => parseBuildArgs(["--preview"]), /needs --out/);
    assert.throws(() => parseBuildArgs(["--target", "x86_64"]), /requires --preview/);
    assert.throws(() => parseBuildArgs(["--target", "both"]), /requires --preview/);
    assert.throws(() => parseBuildArgs(["--out", "/a"]), /only valid with --preview/);
    assert.throws(() => parseBuildArgs(["--preview", "--out"]), /needs a value/);
  });
  test("target map", () => {
    assert.equal(ANDROID_TARGETS.x86_64, "x86_64-linux-android");
    assert.equal(ANDROID_TARGETS.aarch64, "aarch64-linux-android");
  });
});

describe("planBuild: release path unchanged", () => {
  const releaseArgs = [TAURI, "android", "build", "--apk", "--target", "aarch64", "--ci", "--config", "src-tauri/tauri.android.conf.json"];
  for (const argv of [[], ["--debug"], ["--sideload"], ["--unsigned"], ["--pin-first"], ["--target", "aarch64"]]) {
    test(`argv ${JSON.stringify(argv)}`, () => {
      const p = plan(argv);
      assert.deepEqual(p.steps, [{ id: "build:aarch64", cmd: "node", args: releaseArgs }]);
      assert.deepEqual(p.outputs, ["/repo/dist-desktop/VibeSquad.apk", "/repo/dist-desktop/VibeSquad.apk.sha256"]);
    });
  }
  test("modes", () => {
    assert.equal(plan([]).mode, "release");
    assert.equal(plan(["--debug"]).mode, "sideload");
    assert.equal(plan(["--unsigned"]).mode, "unsigned");
  });
});

describe("planBuild: preview", () => {
  test("x86_64 maps to Tauri --target x86_64, debug, outputs only under --out", () => {
    const p = plan(["--preview", "--target", "x86_64", "--out", OUT]);
    assert.equal(p.mode, "preview");
    assert.deepEqual(p.steps[0].args, [TAURI, "android", "build", "--apk", "--debug", "--target", "x86_64", "--ci", "--config", "src-tauri/tauri.android.conf.json"]);
    assert.deepEqual(p.outputs, [join(OUT, "VibeSquad-preview-x86_64.apk")]);
    assert.ok(!p.outputs.some((o) => o.includes("dist-desktop")));
  });
  test("both = x86_64 then aarch64; default target aarch64", () => {
    assert.deepEqual(plan(["--preview", "--target", "both", "--out", OUT]).steps.map((s) => s.abi), ["x86_64", "aarch64"]);
    assert.deepEqual(plan(["--preview", "--out", OUT]).steps.map((s) => s.abi), ["aarch64"]);
  });
  test("preview + sideload rejected", () => {
    assert.throws(() => plan(["--preview", "--sideload", "--out", OUT]), /cannot be combined/);
  });
  test("--out under /tmp, outside root, root itself, project-only, or .. rejected", () => {
    const opts = { scratchRoot, osTmp: "/tmp" };
    assert.throws(() => assertPreviewOutDir("/tmp/vs-out", opts), /temp directories/);
    assert.throws(() => assertPreviewOutDir("/var/tmp/x", opts), /temp directories/);
    assert.throws(() => assertPreviewOutDir(join(work, "elsewhere", "out"), opts), /must be inside/);
    assert.throws(() => assertPreviewOutDir(scratchRoot, opts), /must be inside/);
    assert.throws(() => assertPreviewOutDir(join(scratchRoot, "proj"), opts), /must be inside/);
    assert.throws(() => assertPreviewOutDir(`${scratchRoot}/proj/unit/../../x`, opts), /contains \.\./);
    assert.throws(() => assertPreviewOutDir("relative/out", opts), /absolute/);
  });
  test("symlink leaving the managed root rejected", () => {
    const outside = join(work, "outside");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(scratchRoot, "proj", "unit", "link"));
    assert.throws(() => assertPreviewOutDir(join(scratchRoot, "proj", "unit", "link", "o"), { scratchRoot, osTmp: "/tmp" }), /must be inside/);
  });
  test("a deeper dir under a unit is accepted", () => {
    assert.equal(assertPreviewOutDir(join(OUT, "deep"), { scratchRoot, osTmp: "/tmp" }), join(OUT, "deep"));
  });
});
