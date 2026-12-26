import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import {
  applyWebRendererOverride,
  buildGodotWeb,
  discoverGodotEngines,
  firstUsefulGodotError,
  isGodotProject,
  parseGodotVersion,
  pickGodotEngine,
  readGodotFeatures,
  requiredGodotMinor,
  stripHostPaths,
  upsertWebExportPreset,
} from "../server/try-godot.mjs";

const tmp = process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp", "try-godot");

function makeWorkspace(t) {
  mkdirSync(tmp, { recursive: true });
  const base = mkdtempSync(join(tmp, "tg-"));
  const proj = join(base, "proj");
  const binDir = join(base, "bin");
  const tplRoot = join(base, "templates");
  const outside = join(base, "outside");
  for (const d of [proj, binDir, tplRoot, outside]) mkdirSync(d, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, proj, binDir, tplRoot, outside };
}

function writeStubEngine(binDir, name, scriptBody) {
  const enginePath = join(binDir, name);
  writeFileSync(enginePath, `#!/usr/bin/env node\n${scriptBody}\n`);
  chmodSync(enginePath, 0o755);
  return enginePath;
}

function writeTemplates(tplRoot, version) {
  const dir = join(tplRoot, version);
  mkdirSync(dir, { recursive: true });
  const rel = join(dir, "web_nothreads_release.zip");
  const dbg = join(dir, "web_nothreads_debug.zip");
  writeFileSync(rel, "PK-fake-release");
  writeFileSync(dbg, "PK-fake-debug");
  return { dir, rel, dbg };
}

test("parses Godot project features, versions, renderer override, and presets", () => {
  const projText = [
    "[application]",
    'config/name="Sample Game"',
    'config/features=PackedStringArray("4.8", "Mobile")',
    "",
    "[rendering]",
    'renderer/rendering_method="mobile"',
    "",
  ].join("\n");
  assert.deepEqual(readGodotFeatures(projText), ["4.8", "Mobile"]);
  assert.equal(requiredGodotMinor(projText), "4.8");

  const patched = applyWebRendererOverride(projText);
  assert.match(patched, /renderer\/rendering_method="mobile"/);
  assert.match(patched, /renderer\/rendering_method\.web="gl_compatibility"/);
  assert.equal(applyWebRendererOverride(patched).match(/renderer\/rendering_method\.web=/g).length, 1);

  assert.equal(parseGodotVersion("Godot_v4.8-dev7_linux.x86_64").templateVersion, "4.8.dev7");
  assert.equal(parseGodotVersion("Godot_v4.7.2-stable_linux.x86_64").templateVersion, "4.7.2.stable");

  const existing = [
    "[preset.0]",
    'name="Desktop"',
    'platform="Linux"',
    'include_filter="art/*.txt"',
    'exclude_filter="tools/*, docs/*"',
    "",
    "[preset.0.options]",
    "binary_format/embed_pck=false",
    "",
    "[preset.1]",
    'name="Web"',
    'platform="Web"',
    'export_path="old/index.html"',
    "",
    "[preset.1.options]",
    "variant/thread_support=true",
  ].join("\n");
  const updated = upsertWebExportPreset(existing, {
    presetName: "Web",
    exportPath: ".vs-godot-dist/index.html",
    releaseTemplate: "/tpl/web_nothreads_release.zip",
    debugTemplate: "/tpl/web_nothreads_debug.zip",
  });
  assert.match(updated, /\[preset\.0\]/);
  assert.match(updated, /\[preset\.1\]/);
  assert.equal((updated.match(/^\[preset\.1\]$/gm) || []).length, 1, "replaces existing Web preset in place");
  assert.match(updated, /variant\/thread_support=false/);
  assert.match(updated, /export_path="\.vs-godot-dist\/index\.html"/);
  assert.match(updated, /addons\/vs_playtest\/\*/);
  assert.match(updated, /tools\/\*/);
});

test("stub engine builds single-threaded web release, scrubs env, writes preset in copy, and precompresses assets", async (t) => {
  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), [
    "[application]",
    'config/name="Sample Game"',
    'config/features=PackedStringArray("4.8", "Mobile")',
    "",
    "[rendering]",
    'renderer/rendering_method="mobile"',
  ].join("\n"));
  writeTemplates(tplRoot, "4.8.dev7");

  const stub = writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const fs = require("node:fs");
    const path = require("node:path");
    const args = process.argv.slice(2);
    const logPath = path.join(process.cwd(), ".stub-calls.json");
    const calls = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, "utf8")) : [];
    calls.push({ args, home: process.env.HOME, xdg: process.env.XDG_DATA_HOME, secret: process.env.VIBESQUAD_SECRET || null });
    fs.writeFileSync(logPath, JSON.stringify(calls));
    if (args.includes("--export-release")) {
      const outHtml = args[args.length - 1];
      const outDir = path.dirname(outHtml);
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(outHtml, "<!doctype html><head></head><canvas></canvas>");
      fs.writeFileSync(path.join(outDir, "index.wasm"), Buffer.alloc(4096, 0x61));
      fs.writeFileSync(path.join(outDir, "index.pck"), Buffer.alloc(2048, 0x62));
      fs.writeFileSync(path.join(outDir, "index.js"), "console.log('ok');");
    }
  `);

  assert.equal(isGodotProject(proj), true);
  const discovered = discoverGodotEngines({ engineDirs: [binDir] });
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].path, stub);

  process.env.VIBESQUAD_SECRET = "should-not-leak";
  t.after(() => { delete process.env.VIBESQUAD_SECRET; });

  const distRel = await buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot });
  assert.equal(distRel, ".vs-godot-dist");
  const distDir = join(proj, distRel);
  assert.equal(existsSync(join(distDir, "index.html")), true);
  assert.equal(existsSync(join(distDir, "index.wasm.gz")), true);
  assert.equal(existsSync(join(distDir, "index.pck.gz")), true);
  assert.equal(existsSync(join(distDir, "index.js.gz")), true);
  assert.deepEqual(gunzipSync(readFileSync(join(distDir, "index.wasm.gz"))), Buffer.alloc(4096, 0x61));

  // Verify scrubbed env + private HOME/XDG + import then export order
  const calls = JSON.parse(readFileSync(join(proj, ".stub-calls.json"), "utf8"));
  assert.equal(calls.length, 2);
  assert.ok(calls[0].args.includes("--import"));
  assert.ok(calls[1].args.includes("--export-release"));
  for (const c of calls) {
    assert.equal(c.secret, null, "host secrets must not leak to Godot");
    assert.ok(c.home.startsWith(proj), "HOME must stay inside preview scratch");
    assert.ok(c.xdg.startsWith(c.home), "XDG_DATA_HOME must stay inside private HOME");
  }

  // Verify project.godot and export_presets.cfg were updated in the copy
  assert.match(readFileSync(join(proj, "project.godot"), "utf8"), /renderer\/rendering_method\.web="gl_compatibility"/);
  assert.match(readFileSync(join(proj, "export_presets.cfg"), "utf8"), /variant\/thread_support=false/);
});

test("bad preset name or corrupt export_presets.cfg is refused", async (t) => {
  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", "process.exit(0);");
  writeTemplates(tplRoot, "4.8.dev7");

  await assert.rejects(
    buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot, presetName: "--bad-flag" }),
    { code: "BAD_PRESET" },
  );

  writeFileSync(join(proj, "export_presets.cfg"), "not-a-valid-section-line\n");
  await assert.rejects(
    buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot }),
    { code: "BAD_PRESET" },
  );
});

test("engine missing reports plain message with no host paths", async (t) => {
  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.9")\n');
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", "process.exit(0);");
  writeTemplates(tplRoot, "4.8.dev7");

  assert.throws(() => pickGodotEngine("4.9", discoverGodotEngines({ engineDirs: [binDir] })), {
    code: "GODOT_ENGINE_MISSING",
    message: "Godot 4.9 is not installed on this computer.",
  });
  await assert.rejects(
    buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot }),
    { code: "GODOT_ENGINE_MISSING", message: "Godot 4.9 is not installed on this computer." },
  );
});

test("template missing reports plain message with no host paths", async (t) => {
  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", "process.exit(0);");

  await assert.rejects(
    buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot }),
    {
      code: "GODOT_TEMPLATE_MISSING",
      message: "The Godot 4.8.dev7 web export template is not installed on this computer.",
    },
  );
});

test("timeout stops the engine process group and returns plain timeout message", async (t) => {
  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", "setInterval(() => {}, 1000);");
  writeTemplates(tplRoot, "4.8.dev7");

  await assert.rejects(
    buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot, timeoutMs: 200 }),
    { code: "GODOT_BUILD_FAILED", message: /timed out|longer than 10 minutes/i },
  );
});

test("output outside its folder (traversal or symlink escape) is refused", async (t) => {
  const { proj, binDir, tplRoot, outside } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", "process.exit(0);");
  writeTemplates(tplRoot, "4.8.dev7");

  await assert.rejects(
    buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot, outputDir: "../outside" }),
    { code: "UNSAFE_SCRATCH" },
  );

  symlinkSync(outside, join(proj, "escaped-link"));
  await assert.rejects(
    buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot, outputDir: "escaped-link/sub" }),
    { code: "UNSAFE_SCRATCH" },
  );
});

test("failed engine build strips host paths from first useful error line", async (t) => {
  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    console.error("Godot Engine v4.8.dev7.official");
    console.error("ERROR: Cannot open /home/secretuser/private/shader.gdshader");
    process.exit(1);
  `);
  writeTemplates(tplRoot, "4.8.dev7");

  await assert.rejects(
    buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot }),
    (err) => {
      assert.equal(err.code, "GODOT_BUILD_FAILED");
      assert.match(err.message, /^The game did not build for the browser\./);
      assert.match(err.message, /Cannot open shader\.gdshader/);
      assert.doesNotMatch(err.message, /\/home\/secretuser/);
      return true;
    },
  );

  assert.equal(stripHostPaths("ERROR: /var/lib/foo/bar.gd failed"), "ERROR: bar.gd failed");
  assert.equal(firstUsefulGodotError("Godot Engine v4.8\nWARNING: minor\nSCRIPT ERROR: Parse Error: bad token"), "SCRIPT ERROR: Parse Error: bad token");
});
