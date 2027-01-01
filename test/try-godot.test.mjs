import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createTcpServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { runGrouped, scrubbedEnv } from "../server/preview-safe.mjs";
import {
  applyWebRendererOverride,
  buildGodotWeb,
  canUseBwrapTmpfsSize,
  createBoundedTarExtractor,
  createGzipByteBudget,
  createHeadTailCapture,
  discoverGodotEngines,
  extractBranchScriptErrorLocation,
  fileDiskBytes,
  formatTimeoutMessage,
  isGodotProject,
  linuxMakeDev,
  parseGodotVersion,
  parseMountInfo,
  pickGodotEngine,
  precompressWebAssets,
  readGodotFeatures,
  requiredGodotMinor,
  resolveAllowedDevs,
  scanSandboxDeletedBytes,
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

test("parses Godot project features, versions, renderer override, and writes fresh single Web preset", () => {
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
    'custom_template/release="/evil/desktop.zip"',
    "",
    "[preset.1]",
    "name=Web",
    'platform="Web"',
    'export_path="/etc/evil.html"',
    "",
    "[preset.1.options]",
    "variant/thread_support=true",
    'custom_template/release="/evil/web_tpl.zip"',
    'html/custom_html_shell="/evil/shell.html"',
    'html/head_include="<script>alert(1)</script>"',
  ].join("\n");
  const updated = upsertWebExportPreset(existing, {
    presetName: "Web",
    exportPath: ".vs-godot-dist/index.html",
    releaseTemplate: "/tpl/web_nothreads_release.zip",
    debugTemplate: "/tpl/web_nothreads_debug.zip",
  });
  assert.match(updated, /^\[preset\.0\]$/m);
  assert.doesNotMatch(updated, /^\[preset\.1\]$/m, "only our single Web preset survives");
  assert.doesNotMatch(updated, /\/evil\//, "no custom_template, shell, or paths survive from branch presets");
  assert.doesNotMatch(updated, /alert\(1\)/, "no head_include survives");
  assert.match(updated, /variant\/thread_support=false/);
  assert.match(updated, /export_path="\.vs-godot-dist\/index\.html"/);
  assert.match(updated, /addons\/vs_playtest\/\*/);
  assert.match(updated, /tools\/\*/);
  assert.match(updated, /include_filter="art\/\*\.txt"/);
});

test("stub engine builds single-threaded web release, scrubs env, writes preset in copy, and precompresses assets with manifest", async (t) => {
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
      fs.writeFileSync(path.join(outDir, ".stub-calls.json"), JSON.stringify(calls));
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

  const built = await buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot });
  assert.equal(built.distDir, ".vs-godot-dist");
  assert.equal(built.isGodot, true);
  const distDir = join(proj, built.distDir);
  assert.equal(existsSync(join(distDir, "index.html")), true);
  assert.equal(existsSync(join(distDir, "index.wasm.gz")), true);
  assert.equal(existsSync(join(distDir, "index.pck.gz")), true);
  assert.equal(existsSync(join(distDir, "index.js.gz")), true);
  assert.deepEqual(gunzipSync(readFileSync(join(distDir, "index.wasm.gz"))), Buffer.alloc(4096, 0x61));

  // Verify gzManifest hashes match written files
  const wasmRaw = readFileSync(join(distDir, "index.wasm"));
  const wasmGz = readFileSync(join(distDir, "index.wasm.gz"));
  assert.deepEqual(built.gzManifest["/index.wasm"], {
    srcSize: wasmRaw.length,
    srcSha256: createHash("sha256").update(wasmRaw).digest("hex"),
    gzSize: wasmGz.length,
    gzSha256: createHash("sha256").update(wasmGz).digest("hex"),
  });

  // Verify scrubbed env + private HOME/XDG + import then export order
  // (in tmpfs mode only outDir is copied back to host, so the stub mirrors the report inside distDir).
  const calls = JSON.parse(readFileSync(join(distDir, ".stub-calls.json"), "utf8"));
  assert.equal(calls.length, 2);
  assert.ok(calls[0].args.includes("--import"));
  assert.ok(calls[1].args.includes("--export-release"));
  for (const c of calls) {
    assert.equal(c.secret, null, "host secrets must not leak to Godot");
    assert.equal(c.home, "/vs-home", "HOME must live outside /work inside its own private dir");
    assert.equal(c.xdg, "/vs-home/.local/share", "XDG_DATA_HOME must stay inside private HOME");
  }

  // Verify project.godot and export_presets.cfg were updated in the copy with sandbox template paths
  assert.match(readFileSync(join(proj, "project.godot"), "utf8"), /renderer\/rendering_method\.web="gl_compatibility"/);
  assert.match(readFileSync(join(proj, "export_presets.cfg"), "utf8"), /variant\/thread_support=false/);
  assert.match(readFileSync(join(proj, "export_presets.cfg"), "utf8"), /custom_template\/release="\/opt\/godot\/templates\/web_nothreads_release\.zip"/);
});

test("H1: planted .gz symlink does not overwrite outside host file, and committed symlinks are refused", async (t) => {
  const { proj, binDir, tplRoot, outside } = makeWorkspace(t);
  const victim = join(outside, "victim.txt");
  writeFileSync(victim, "HOST_SECRET_DO_NOT_OVERWRITE");
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeTemplates(tplRoot, "4.8.dev7");

  // Stub engine plants a symlink index.wasm.gz -> outside/victim.txt during export
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const fs = require("node:fs");
    const path = require("node:path");
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      const outHtml = args[args.length - 1];
      const outDir = path.dirname(outHtml);
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(outHtml, "<!doctype html><head></head>");
      fs.writeFileSync(path.join(outDir, "index.wasm"), Buffer.alloc(1024, 0x42));
      fs.symlinkSync(${JSON.stringify(victim)}, path.join(outDir, "index.wasm.gz"));
    }
  `);

  const built = await buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot });
  assert.equal(readFileSync(victim, "utf8"), "HOST_SECRET_DO_NOT_OVERWRITE", "outside file must not change");
  const gzPath = join(proj, built.distDir, "index.wasm.gz");
  assert.equal(lstatSync(gzPath).isSymbolicLink(), false, ".gz must be replaced with a regular file");
  assert.deepEqual(gunzipSync(readFileSync(gzPath)), Buffer.alloc(1024, 0x42));

  // Committed symlink for export_presets.cfg pointing outside must be refused without touching victim
  rmSync(join(proj, "export_presets.cfg"), { force: true });
  symlinkSync(victim, join(proj, "export_presets.cfg"));
  await assert.rejects(
    buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot }),
    { code: "UNSAFE_SCRATCH" },
  );
  assert.equal(readFileSync(victim, "utf8"), "HOST_SECRET_DO_NOT_OVERWRITE");

  // Committed symlink for project.godot pointing outside must be refused without touching victim
  rmSync(join(proj, "export_presets.cfg"), { force: true });
  rmSync(join(proj, "project.godot"), { force: true });
  symlinkSync(victim, join(proj, "project.godot"));
  await assert.rejects(
    buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot }),
    { code: "UNSAFE_SCRATCH" },
  );
  assert.equal(readFileSync(victim, "utf8"), "HOST_SECRET_DO_NOT_OVERWRITE");

  // Committed .vs-home symlink pointing outside must never be created into or touched
  rmSync(join(proj, ".vs-godot-dist"), { recursive: true, force: true });
  rmSync(join(proj, "project.godot"), { force: true });
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  rmSync(join(proj, ".vs-home"), { recursive: true, force: true });
  const symTarget = join(outside, "created-via-symlink");
  symlinkSync(symTarget, join(proj, ".vs-home"));
  assert.throws(() => scrubbedEnv(join(proj, ".vs-home")), { code: "UNSAFE_SCRATCH" });
  assert.throws(() => scrubbedEnv(join(proj, ".vs-home", "nested")), { code: "UNSAFE_SCRATCH" });
  assert.equal(existsSync(symTarget), false, "scrubbedEnv must never mkdir through a symlink");
  await buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot });
  assert.equal(existsSync(symTarget), false, "buildGodotWeb must keep private HOME outside the checkout and never touch .vs-home symlink");
  assert.equal(readFileSync(victim, "utf8"), "HOST_SECRET_DO_NOT_OVERWRITE");
});

test("H1/L3: detached grandchild and setsid child spawned inside bwrap are dead after build returns", async (t) => {
  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeTemplates(tplRoot, "4.8.dev7");
  const detachedMarker = join(proj, ".detached-later");
  const setsidMarker = join(proj, ".setsid-later");
  const reportFile = join(proj, ".vs-godot-dist", ".spawned.json");

  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const fs = require("node:fs");
    const path = require("node:path");
    const { spawn } = require("node:child_process");
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      const gc = spawn(process.execPath, ["-e", 'setTimeout(() => require("node:fs").writeFileSync("/work/.detached-later", "pwned"), 250)'], {
        stdio: "ignore",
      });
      gc.unref();
      const ss = spawn(process.execPath, ["-e", 'setTimeout(() => require("node:fs").writeFileSync("/work/.setsid-later", "pwned"), 250)'], {
        detached: true,
        stdio: "ignore",
      });
      ss.unref();
      const outHtml = args[args.length - 1];
      const outDir = path.dirname(outHtml);
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, ".spawned.json"), JSON.stringify({ gc: gc.pid, ss: ss.pid }));
      fs.writeFileSync(outHtml, "<!doctype html><head></head>");
    }
  `);

  await buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot });
  const spawned = JSON.parse(readFileSync(reportFile, "utf8"));
  assert.ok(Number.isInteger(spawned.gc) && spawned.gc > 1);
  assert.ok(Number.isInteger(spawned.ss) && spawned.ss > 1);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(existsSync(detachedMarker), false, "detached grandchild must be dead after bwrap exits");
  assert.equal(existsSync(setsidMarker), false, "setsid child must be dead after bwrap exits");
});

test("L3: sandbox hides host files outside the box, masks worktree .git, blocks network, and refuses missing bwrap", async (t) => {
  const { proj, binDir, tplRoot, outside } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeFileSync(join(proj, ".git"), "gitdir: /secret/host/main/.git/worktrees/demo\n");
  writeTemplates(tplRoot, "4.8.dev7");
  const secretHostFile = join(outside, "host-secret.txt");
  writeFileSync(secretHostFile, "TOP_SECRET_OUTSIDE_BOX");

  // Host loopback server to prove the sandbox has no network access to the host
  let hostAccepted = false;
  const tcpSrv = createTcpServer((sock) => { hostAccepted = true; sock.destroy(); });
  await new Promise((r) => tcpSrv.listen(0, "127.0.0.1", r));
  t.after(() => tcpSrv.close());
  const port = tcpSrv.address().port;

  const probeReport = join(proj, ".vs-godot-dist", ".probe.json");
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const fs = require("node:fs");
    const path = require("node:path");
    const os = require("node:os");
    const net = require("node:net");
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      const secretReadable = (() => {
        try { return fs.readFileSync(${JSON.stringify(secretHostFile)}, "utf8"); } catch { return null; }
      })();
      const gitContent = (() => {
        try { return fs.readFileSync("/work/.git", "utf8"); } catch { return null; }
      })();
      const vsHomeExists = fs.existsSync(${JSON.stringify(join(homedir(), ".vibesquad"))});
      const nonLoopbackIfaces = Object.entries(os.networkInterfaces())
        .filter(([, addrs]) => (addrs || []).some((a) => !a.internal))
        .map(([name]) => name);
      const sock = net.connect(${port}, "127.0.0.1");
      const connectResult = new Promise((res) => {
        sock.setTimeout(300, () => { sock.destroy(); res("timeout"); });
        sock.once("connect", () => { sock.destroy(); res("connected"); });
        sock.once("error", (e) => res(e.code || "error"));
      });
      connectResult.then((netErr) => {
        const outHtml = args[args.length - 1];
        const outDir = path.dirname(outHtml);
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, ".probe.json"), JSON.stringify({
          secretReadable,
          gitContent,
          vsHomeExists,
          nonLoopbackIfaces,
          netErr,
        }));
        fs.writeFileSync(outHtml, "<!doctype html><head></head>");
      });
    }
  `);

  await buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot });
  const probe = JSON.parse(readFileSync(probeReport, "utf8"));
  assert.equal(probe.secretReadable, null, "host file outside box must not be visible");
  assert.equal(probe.gitContent, "", "worktree .git pointer file must be masked");
  assert.equal(probe.vsHomeExists, false, "~/.vibesquad must not be visible inside box");
  assert.deepEqual(probe.nonLoopbackIfaces, [], "no external network interfaces inside box");
  assert.notEqual(probe.netErr, "connected", "sandbox must not reach host TCP listener");
  assert.equal(hostAccepted, false, "host TCP listener must never receive a connection");

  // Missing bwrap must refuse the build and never run unboxed
  const unboxedMarker = join(proj, ".ran-unboxed");
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `require("node:fs").writeFileSync(${JSON.stringify(unboxedMarker)}, "yes");`);
  await assert.rejects(
    buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot, bwrapPath: join(outside, "no-such-bwrap") }),
    { code: "GODOT_SANDBOX_UNAVAILABLE" },
  );
  assert.equal(existsSync(unboxedMarker), false, "engine must never run unboxed when bwrap is missing");
});

test("M1/L3: multi-file precompress enforces per-file cap, total cap, and total raw output cap", async (t) => {
  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeTemplates(tplRoot, "4.8.dev7");

  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const fs = require("node:fs");
    const path = require("node:path");
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      const outHtml = args[args.length - 1];
      const outDir = path.dirname(outHtml);
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(outHtml, "<!doctype html><head></head>");
      // Sorted names: a.js (1000B), b.pck (1000B), c.wasm (2500B - over per-file cap), d.js (1000B - over total cap)
      fs.writeFileSync(path.join(outDir, "a.js"), Buffer.alloc(1000, 0x41));
      fs.writeFileSync(path.join(outDir, "b.pck"), Buffer.alloc(1000, 0x42));
      fs.writeFileSync(path.join(outDir, "c.wasm"), Buffer.alloc(2500, 0x43));
      fs.writeFileSync(path.join(outDir, "d.js"), Buffer.alloc(1000, 0x44));
    }
  `);

  const built = await buildGodotWeb(proj, {}, {
    engineDirs: [binDir],
    templatesRoot: tplRoot,
    maxGzipFileBytes: 1500,
    maxGzipTotalBytes: 2200,
    maxOutputBytes: 32_000, // 5 files * 4 KiB metadata charge + ~5.5 KiB raw content
  });
  const distDir = join(proj, built.distDir);
  assert.equal(existsSync(join(distDir, "a.js.gz")), true, "a.js fits within caps");
  assert.equal(existsSync(join(distDir, "b.pck.gz")), true, "b.pck fits within caps");
  assert.equal(existsSync(join(distDir, "c.wasm.gz")), false, "c.wasm exceeds per-file cap and must be served plain");
  assert.equal(existsSync(join(distDir, "d.js.gz")), false, "d.js exceeds total cap and must be served plain");
  assert.deepEqual(Object.keys(built.gzManifest).sort(), ["/a.js", "/b.pck"]);

  // Total raw output cap refuses the build
  await assert.rejects(
    buildGodotWeb(proj, {}, {
      engineDirs: [binDir],
      templatesRoot: tplRoot,
      maxOutputBytes: 2000,
    }),
    { code: "GODOT_OUTPUT_TOO_LARGE" },
  );
});

test("L2: engine binary placed inside the project directory is ignored", async (t) => {
  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeTemplates(tplRoot, "4.8.dev7");
  const marker = join(proj, ".evil-engine-ran");
  // Plant an executable Godot binary inside the project itself
  writeStubEngine(proj, "Godot_v4.8-dev7_linux.x86_64", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");`);
  // Leave trusted binDir empty: build must fail with GODOT_ENGINE_MISSING and never run the project binary
  await assert.rejects(
    buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot }),
    { code: "GODOT_ENGINE_MISSING" },
  );
  assert.equal(existsSync(marker), false, "project-local engine binary must never be executed");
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

test("L1: timeout stops the sandbox and returns plain timeout message with the real limit", async (t) => {
  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", "setInterval(() => {}, 1000);");
  writeTemplates(tplRoot, "4.8.dev7");

  assert.equal(formatTimeoutMessage(10 * 60_000), "The build took longer than 10 minutes and was stopped.");
  assert.equal(formatTimeoutMessage(60_000), "The build took longer than 1 minute and was stopped.");
  assert.equal(formatTimeoutMessage(30_000), "The build took longer than 30 seconds and was stopped.");
  assert.equal(formatTimeoutMessage(200), "The build took longer than 200 ms and was stopped.");

  await assert.rejects(
    buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot, timeoutMs: 200 }),
    { code: "GODOT_BUILD_TIMEOUT", message: "The build took longer than 200 ms and was stopped." },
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

test("H2/L2: failed engine build never forwards raw output or secrets, only fixed sentence + verified res:// file:line", async (t) => {
  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  mkdirSync(join(proj, "scripts"), { recursive: true });
  writeFileSync(join(proj, "scripts", "player.gd"), "extends Node\n");
  writeTemplates(tplRoot, "4.8.dev7");

  // Case 1: secret in error with NO existing branch script location
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    console.error("ERROR: TOP_SECRET_TOKEN_XYZ987 at /home/secretuser/private/shader.gdshader");
    console.error("res://scripts/does_not_exist.gd:99");
    process.exit(1);
  `);
  await assert.rejects(
    buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot }),
    (err) => {
      assert.equal(err.code, "GODOT_IMPORT_FAILED");
      assert.equal(err.message, "The game could not be opened for a browser build.");
      assert.doesNotMatch(err.message, /TOP_SECRET_TOKEN_XYZ987/);
      assert.doesNotMatch(err.message, /secretuser/);
      assert.doesNotMatch(err.message, /does_not_exist/);
      return true;
    },
  );

  // Case 2: secret on same line as an existing branch script res://scripts/player.gd:42
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const args = process.argv.slice(2);
    if (args.includes("--import")) process.exit(0);
    console.error("SCRIPT ERROR: TOP_SECRET_TOKEN_XYZ987 Parse Error in res://scripts/player.gd:42");
    process.exit(1);
  `);
  await assert.rejects(
    buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot }),
    (err) => {
      assert.equal(err.code, "GODOT_EXPORT_FAILED");
      assert.equal(err.message, "The game could not be exported for the browser (res://scripts/player.gd:42).");
      assert.equal(err.scriptLocation, "res://scripts/player.gd:42");
      assert.doesNotMatch(err.message, /TOP_SECRET_TOKEN_XYZ987/);
      return true;
    },
  );

  // Unit checks for extractBranchScriptErrorLocation
  assert.equal(extractBranchScriptErrorLocation(proj, "res://scripts/player.gd:7 SECRET"), "res://scripts/player.gd:7");
  assert.equal(extractBranchScriptErrorLocation(proj, "res://scripts/missing.gd:7"), null);
  assert.equal(extractBranchScriptErrorLocation(proj, "res://../outside.gd:7"), null);
});

test("L2: runGrouped captureOutput enforces maxOutputBytes cap on stdout and stderr", async (t) => {
  const { proj } = makeWorkspace(t);
  const res = await runGrouped(
    [process.execPath, "-e", "process.stdout.write('A'.repeat(4096)); process.stderr.write('B'.repeat(4096));"],
    { cwd: proj, env: process.env, timeoutMs: 5000, captureOutput: true, maxOutputBytes: 256 },
  );
  assert.equal(res.code, 0);
  assert.equal(Buffer.byteLength(res.stdout), 256);
  assert.equal(Buffer.byteLength(res.stderr), 256);
});

test("L2: head+tail capture keeps first and last 64 KB so a late script error is found", async (t) => {
  const cap = createHeadTailCapture(64);
  cap.push(Buffer.from("HEAD_START_" + "x".repeat(200) + "_TAIL_END"));
  const text = cap.toString();
  assert.match(text, /^HEAD_START_/);
  assert.match(text, /_TAIL_END$/);
  assert.ok(Buffer.byteLength(text) <= 129);

  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  mkdirSync(join(proj, "scripts"), { recursive: true });
  writeFileSync(join(proj, "scripts", "late.gd"), "extends Node\n");
  writeTemplates(tplRoot, "4.8.dev7");
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const args = process.argv.slice(2);
    if (args.includes("--import")) process.exit(0);
    process.stderr.write("N".repeat(200 * 1024), () => {
      process.stderr.write("\\nSCRIPT ERROR: Parse Error in res://scripts/late.gd:88\\n", () => {
        process.exit(1);
      });
    });
  `);

  await assert.rejects(
    buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot }),
    (err) => {
      assert.equal(err.code, "GODOT_EXPORT_FAILED");
      assert.equal(err.scriptLocation, "res://scripts/late.gd:88");
      assert.equal(err.message, "The game could not be exported for the browser (res://scripts/late.gd:88).");
      return true;
    },
  );
});

test("M2: runGrouped kills unref'd grandchildren after normal exit, never hits empty group or unrelated PID, and kills group on timeout", async (t) => {
  const { proj } = makeWorkspace(t);
  const groupSignals = [];
  const positiveSignals = [];
  const realKill = process.kill.bind(process);
  t.mock.method(process, "kill", (pid, sig) => {
    if (pid < 0) groupSignals.push({ pid, sig });
    else if (pid > 0) positiveSignals.push({ pid, sig });
    return realKill(pid, sig);
  });

  // Case 1: leader spawns an unref'd grandchild and exits 0 -> grandchild is killed without negative-PID signal
  const normalGcMarker = join(proj, ".normal-exit-gc-lived");
  const okWithGc = await runGrouped(
    [
      process.execPath,
      "-e",
      `const { spawn } = require("node:child_process"); const gc = spawn(process.execPath, ["-e", 'setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(normalGcMarker)}, "alive"), 300)'], { stdio: "ignore" }); gc.unref(); process.exit(0);`,
    ],
    { cwd: proj, env: process.env, timeoutMs: 5000 },
  );
  assert.equal(okWithGc.code, 0);
  assert.deepEqual(groupSignals, [], "must never call process.kill(-pid) after leader has exited");
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(existsSync(normalGcMarker), false, "unref'd grandchild must be killed before runGrouped resolves");

  // Case 2: empty group exits 0 -> zero negative-PID signals and an unrelated PID is never touched
  const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  t.after(() => { try { realKill(unrelated.pid, "SIGKILL"); } catch {} });
  positiveSignals.length = 0;
  const okEmpty = await runGrouped([process.execPath, "-e", "process.exit(0)"], { cwd: proj, env: process.env, timeoutMs: 5000 });
  assert.equal(okEmpty.code, 0);
  assert.deepEqual(groupSignals, [], "must never call process.kill(-pid) after empty group exits");
  assert.equal(positiveSignals.some((s) => s.pid === unrelated.pid), false, "must never signal an unrelated PID");
  assert.doesNotThrow(() => realKill(unrelated.pid, 0), "unrelated process must still be alive");

  // Case 3: leader + grandchild timed out while leader is alive -> both killed
  const marker = join(proj, ".gc-lived");
  const timed = await runGrouped(
    [
      process.execPath,
      "-e",
      `const { spawn } = require("node:child_process"); spawn(process.execPath, ["-e", 'setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "alive"), 300)'], { stdio: "ignore" }); setInterval(() => {}, 1000);`,
    ],
    { cwd: proj, env: process.env, timeoutMs: 150 },
  );
  assert.equal(timed.timedOut, true);
  assert.ok(groupSignals.length >= 1, "group kill fires while leader is verified alive");
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(existsSync(marker), false, "grandchild must be dead after timeout");
});

test("L2: gzip byte budget counts chunks while streaming so two compressors cannot both pass total cap", async (t) => {
  const budget = createGzipByteBudget(80, 100);
  const s1 = budget.createStream();
  const s2 = budget.createStream();
  assert.equal(s1.reserve(60), true);
  assert.equal(budget.total, 60);
  assert.equal(s2.reserve(50), false, "second concurrent stream must fail while first holds 60/100");
  s2.release();
  assert.equal(budget.total, 60, "failed stream release must only refund its own bytes");
  assert.equal(s1.reserve(20), true);
  assert.equal(budget.total, 80);

  // Two small incompressible files (raw sum <= cap, gzip sum > cap due to header+trailer) via precompressWebAssets
  const { proj } = makeWorkspace(t);
  const outDir = join(proj, "dist");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "a.js"), Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
  writeFileSync(join(outDir, "b.js"), Buffer.from([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]));
  const manifest = await precompressWebAssets(outDir, proj, {
    maxOutputBytes: 1000,
    maxGzipFileBytes: 100,
    maxGzipTotalBytes: 40,
    concurrency: 2,
  });
  const totalGz = Object.values(manifest).reduce((sum, entry) => sum + entry.gzSize, 0);
  assert.ok(totalGz <= 40, `total gzip bytes ${totalGz} must stay <= 40`);
  assert.equal(Object.keys(manifest).length, 1, "only one of the two concurrent files can fit inside 40B gzip cap");
});

test("L3: bubblewrap disables nested user namespaces inside the sandbox", async (t) => {
  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeTemplates(tplRoot, "4.8.dev7");
  const report = join(proj, ".vs-godot-dist", ".userns.json");
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const fs = require("node:fs");
    const path = require("node:path");
    const { spawnSync } = require("node:child_process");
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      const r = spawnSync("/usr/bin/unshare", ["-U", "/usr/bin/true"], { encoding: "utf8" });
      const outHtml = args[args.length - 1];
      const outDir = path.dirname(outHtml);
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, ".userns.json"), JSON.stringify({ status: r.status, stderr: r.stderr || "" }));
      fs.writeFileSync(outHtml, "<!doctype html><head></head>");
    }
  `);
  await buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot });
  const res = JSON.parse(readFileSync(report, "utf8"));
  assert.notEqual(res.status, 0, "nested unshare -U must fail when --disable-userns is enabled");
});

test("M3: tmpfs --size cap, scratch disk cap, systemd MemoryMax, abort signal kill, and missing systemd-run fallback", async (t) => {
  const { proj, binDir, tplRoot, outside } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeTemplates(tplRoot, "4.8.dev7");

  // 1) tmpfs --size cap enforced inside sandbox
  const tmpfsReport = join(proj, ".vs-godot-dist", ".tmpfs.json");
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const fs = require("node:fs");
    const path = require("node:path");
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      let errCode = null;
      try {
        fs.writeFileSync("/tmp/fill.bin", Buffer.alloc(4 * 1024 * 1024, 0x41));
      } catch (e) {
        errCode = e.code || String(e);
      }
      const outHtml = args[args.length - 1];
      const outDir = path.dirname(outHtml);
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, ".tmpfs.json"), JSON.stringify({ errCode }));
      fs.writeFileSync(outHtml, "<!doctype html><head></head>");
    }
  `);
  await buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot, tmpfsBytes: 1024 * 1024 });
  assert.equal(JSON.parse(readFileSync(tmpfsReport, "utf8")).errCode, "ENOSPC", "/tmp tmpfs must enforce --size cap");

  // 2) Missing systemd-run still builds with other limits and warns only once
  const warns = [];
  t.mock.method(console, "warn", (...args) => { warns.push(args.join(" ")); });
  const noSystemd = join(outside, "no-such-systemd-run");
  await buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot, systemdRunPath: noSystemd, tmpfsBytes: 1024 * 1024 });
  await buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot, systemdRunPath: noSystemd, tmpfsBytes: 1024 * 1024 });
  assert.equal(warns.filter((w) => /systemd-run/.test(w)).length, 1, "missing systemd-run warning must be logged once");

  // 3) Scratch disk cap kills build and detached grandchild with GODOT_DISK_LIMIT
  const diskMarker = join(proj, ".disk-gc-survived");
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const fs = require("node:fs");
    const { spawn } = require("node:child_process");
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      const gc = spawn(process.execPath, ["-e", 'setTimeout(() => require("node:fs").writeFileSync("/work/.disk-gc-survived", "yes"), 400)'], { detached: true, stdio: "ignore" });
      gc.unref();
      fs.writeFileSync("/work/blob.bin", Buffer.alloc(512 * 1024, 0x58));
      setInterval(() => {}, 1000);
    }
  `);
  await assert.rejects(
    buildGodotWeb(proj, {}, {
      engineDirs: [binDir],
      templatesRoot: tplRoot,
      maxScratchBytes: 128 * 1024,
      diskCheckIntervalMs: 50,
      timeoutMs: 5000,
    }),
    { code: "GODOT_DISK_LIMIT", message: "The build used too much disk space and was stopped." },
  );
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(existsSync(diskMarker), false, "detached grandchild must be killed when disk cap trips");
  rmSync(join(proj, "blob.bin"), { force: true });

  // 4) AbortSignal stops a build running inside systemd-run scope and kills detached grandchild
  const abortMarker = join(proj, ".abort-gc-survived");
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const { spawn } = require("node:child_process");
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      const gc = spawn(process.execPath, ["-e", 'setTimeout(() => require("node:fs").writeFileSync("/work/.abort-gc-survived", "yes"), 400)'], { detached: true, stdio: "ignore" });
      gc.unref();
      setInterval(() => {}, 1000);
    }
  `);
  const ac = new AbortController();
  const abortTimer = setTimeout(() => ac.abort(), 250);
  try {
    await assert.rejects(
      buildGodotWeb(proj, { signal: ac.signal }, { engineDirs: [binDir], templatesRoot: tplRoot, timeoutMs: 5000 }),
      { code: "GODOT_BUILD_CANCELLED", message: "The build was stopped." },
    );
  } finally {
    clearTimeout(abortTimer);
  }
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(existsSync(abortMarker), false, "detached grandchild must be killed when AbortSignal fires");

  // 5) systemd-run MemoryMax stops a runaway allocator
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      const chunks = [];
      while (true) chunks.push(Buffer.alloc(16 * 1024 * 1024, 0x77));
    }
  `);
  await assert.rejects(
    buildGodotWeb(proj, {}, { engineDirs: [binDir], templatesRoot: tplRoot, memoryMax: "64M", timeoutMs: 10_000 }),
    (err) => err?.code === "GODOT_EXPORT_FAILED",
  );
});

test("M1/L4: chmod 0300 hidden dir and unlinked open file trip GODOT_DISK_LIMIT and home cleanup chmods before rmSync", async (t) => {
  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeTemplates(tplRoot, "4.8.dev7");
  const hiddenDir = join(proj, "hidden");
  t.after(() => { try { chmodSync(hiddenDir, 0o700); } catch {} });

  // Case 1: write past cap into /work/hidden and chmod 0300 it (and lock a /vs-home subdir too)
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      fs.mkdirSync("/work/hidden", { recursive: true });
      fs.writeFileSync("/work/hidden/blob.bin", Buffer.alloc(512 * 1024, 0x59));
      fs.chmodSync("/work/hidden", 0o300);
      fs.mkdirSync("/vs-home/locked", { recursive: true });
      fs.writeFileSync("/vs-home/locked/x.bin", "locked");
      fs.chmodSync("/vs-home/locked", 0o000);
      setInterval(() => {}, 1000);
    }
  `);
  await assert.rejects(
    buildGodotWeb(proj, {}, {
      engineDirs: [binDir],
      templatesRoot: tplRoot,
      maxScratchBytes: 128 * 1024,
      diskCheckIntervalMs: 50,
      timeoutMs: 5000,
    }),
    { code: "GODOT_DISK_LIMIT", message: "The build used too much disk space and was stopped." },
  );
  rmSync(hiddenDir, { recursive: true, force: true });
  const leftoverHomes = readdirSync(dirname(proj)).filter((n) => n.startsWith(".vs-godot-home-"));
  assert.deepEqual(leftoverHomes, [], "private HOME containing chmod 0000 dir must be cleaned up cleanly");

  // Case 2: unlinked-but-open file held by a sandbox process exceeding cap trips GODOT_DISK_LIMIT via /proc/<pid>/fd
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      const fd = fs.openSync("/work/unlinked.bin", "w+");
      fs.writeSync(fd, Buffer.alloc(2 * 1024 * 1024, 0x5a));
      fs.unlinkSync("/work/unlinked.bin");
      globalThis.__keepOpenFd = fd;
      setInterval(() => {}, 1000);
    }
  `);
  await assert.rejects(
    buildGodotWeb(proj, {}, {
      engineDirs: [binDir],
      templatesRoot: tplRoot,
      maxScratchBytes: 128 * 1024,
      diskCheckIntervalMs: 50,
      timeoutMs: 5000,
    }),
    { code: "GODOT_DISK_LIMIT", message: "The build used too much disk space and was stopped." },
  );
});

test("M1: unrelated filesystem writes and dup'd unlinked fds do not falsely trip GODOT_DISK_LIMIT; detached child unlinked file does", async (t) => {
  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeTemplates(tplRoot, "4.8.dev7");
  const unrelatedFile = join(dirname(proj), "unrelated-host-growth.bin");
  t.after(() => { rmSync(unrelatedFile, { force: true }); });

  // 1) Unrelated 2 MB write on the same filesystem + 96 KB unlinked file held via 3 fds (deduped) must pass 128 KB cap
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const fs = require("node:fs");
    const path = require("node:path");
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      const fd1 = fs.openSync("/work/dup.bin", "w+");
      fs.writeSync(fd1, Buffer.alloc(96 * 1024, 0x41));
      const fd2 = fs.openSync("/proc/self/fd/" + fd1, "r");
      const fd3 = fs.openSync("/proc/self/fd/" + fd1, "r");
      fs.unlinkSync("/work/dup.bin");
      globalThis.__fds = [fd1, fd2, fd3];
      // Also create a regular file named with " (deleted)" suffix to ensure nlink === 0 avoids double counting
      const fdNamed = fs.openSync("/work/keep (deleted)", "w+");
      fs.writeSync(fdNamed, Buffer.alloc(16 * 1024, 0x42));
      globalThis.__fdNamed = fdNamed;
      setTimeout(() => {
        fs.mkdirSync(".vs-godot-dist", { recursive: true });
        fs.writeFileSync(path.join(".vs-godot-dist", "index.html"), "<!doctype html><title>ok</title>");
        fs.closeSync(fd1);
        fs.closeSync(fd2);
        fs.closeSync(fd3);
        fs.closeSync(fdNamed);
      }, 250);
    }
  `);
  const growthTimer = setInterval(() => {
    writeFileSync(unrelatedFile, Buffer.alloc(2 * 1024 * 1024, 0x58));
  }, 20);
  try {
    const res = await buildGodotWeb(proj, {}, {
      engineDirs: [binDir],
      templatesRoot: tplRoot,
      maxScratchBytes: 128 * 1024,
      diskCheckIntervalMs: 50,
      timeoutMs: 5000,
    });
    assert.equal(res.isGodot, true);
  } finally {
    clearInterval(growthTimer);
  }

  // 2) Detached grandchild (own setsid/pgrp) holding an unlinked-but-open file past cap DOES trip GODOT_DISK_LIMIT
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const { spawn } = require("node:child_process");
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      const gc = spawn(process.execPath, ["-e", \`
        const fs = require("node:fs");
        const fd = fs.openSync("/work/gc-unlinked.bin", "w+");
        fs.writeSync(fd, Buffer.alloc(512 * 1024, 0x5c));
        fs.unlinkSync("/work/gc-unlinked.bin");
        globalThis.__gcFd = fd;
        setInterval(() => {}, 1000);
      \`], { detached: true, stdio: "ignore" });
      gc.unref();
      setInterval(() => {}, 1000);
    }
  `);
  await assert.rejects(
    buildGodotWeb(proj, {}, {
      engineDirs: [binDir],
      templatesRoot: tplRoot,
      maxScratchBytes: 128 * 1024,
      diskCheckIntervalMs: 50,
      timeoutMs: 5000,
    }),
    { code: "GODOT_DISK_LIMIT", message: "The build used too much disk space and was stopped." },
  );
});

test("Hub764: fileDiskBytes counts allocated blocks, and fallocate -n trips GODOT_DISK_LIMIT", async (t) => {
  assert.equal(fileDiskBytes({ size: 2048, blocks: 2 }), 2048);
  assert.equal(fileDiskBytes({ size: 0, blocks: 2048 }), 1024 * 1024);
  assert.equal(fileDiskBytes({ size: 512, blocks: undefined }), 512);
  assert.equal(fileDiskBytes({ size: 512, blocks: -1 }), 512);

  if (!existsSync("/usr/bin/fallocate")) return;
  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeTemplates(tplRoot, "4.8.dev7");
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const fs = require("node:fs");
    const { spawnSync } = require("node:child_process");
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      fs.closeSync(fs.openSync("/work/falloc.bin", "w"));
      const r = spawnSync("/usr/bin/fallocate", ["-n", "-l", "1M", "/work/falloc.bin"], { stdio: "ignore" });
      if (r.status !== 0) process.exit(2);
      setInterval(() => {}, 1000);
    }
  `);
  await assert.rejects(
    buildGodotWeb(proj, {}, {
      engineDirs: [binDir],
      templatesRoot: tplRoot,
      maxScratchBytes: 128 * 1024,
      diskCheckIntervalMs: 50,
      timeoutMs: 5000,
      useTmpfsScratch: false,
    }),
    { code: "GODOT_DISK_LIMIT", message: "The build used too much disk space and was stopped." },
  );
  rmSync(join(proj, "falloc.bin"), { force: true });
});

test("Hub764: scanSandboxDeletedBytes accounts for deleted /proc/<pid>/maps entries and deduplicates with open fds", () => {
  const allowedDev = linuxMakeDev(0xfc, 0x00);
  const otherDev = linuxMakeDev(0x00, 0x01);
  const makeStatLine = (pid, ppid, starttime, state = "S") =>
    `${pid} (node (worker)) ${state} ${ppid} ${pid} ${pid} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 ${starttime} 0 0`;
  const procErr = (code) => Object.assign(new Error(code), { code });

  const stats = new Map([
    ["/proc/100/stat", makeStatLine(100, 1, "1000")],
    ["/proc/200/stat", makeStatLine(200, 100, "1010")],
  ]);
  // PID 100 holds:
  // - deleted mmap of inode 222 (also open fd in PID 200 with blocks > size = 512 KB,
  //   EPERM on PID 100's map_files -> must NOT fail closed and must NOT double-count!)
  // - deleted anonymous/otherDev/non-deleted mappings (ignored, no false unreadable)
  // PID 200 holds:
  // - two readable deleted mappings of inode 333 (keep max = 96 KB, not sum)
  // - readable deleted mapping of inode 666 (unmapped tail + fallocate blocks = 300 KB)
  // - still-linked file literally ending in " (deleted)" (nlink !== 0, skipped)
  const mapsByPid = new Map([
    [100, [
      "7fff00100000-7fff00140000 rw-s 00000000 fc:00 222                        /work/shared.bin (deleted)",
      "7fff00300000-7fff00310000 rw-p 00000000 00:00 0                          /dev/zero (deleted)",
      "7fff00400000-7fff00480000 rw-s 00000000 00:01 444                        /memfd:foo (deleted)",
      "7fff00500000-7fff00580000 r--p 00000000 fc:00 555                        /work/live.bin",
    ].join("\n")],
    [200, [
      "7fff00200000-7fff00208000 r--p 00000000 fc:00 333                        /work/two.bin (deleted)",
      "7fff00210000-7fff00218000 r--p 00010000 fc:00 333                        /work/two.bin (deleted)",
      "7fff00600000-7fff00620000 rw-s 00000000 fc:00 666                        /work/mapfiles.bin (deleted)",
      "7fff00700000-7fff00710000 r--p 00000000 fc:00 777                        /work/still-linked (deleted)",
    ].join("\n")],
  ]);
  const res = scanSandboxDeletedBytes(100, "1000", new Set([allowedDev]), {
    platform: "linux",
    procRoot: "/proc",
    myUid: 1000,
    readdir: (p) => {
      if (p === "/proc") return ["100", "200"];
      if (p === "/proc/100/fd") return [];
      if (p === "/proc/200/fd") return ["3"];
      throw procErr("ENOENT");
    },
    readFile: (p) => {
      if (stats.has(p)) return stats.get(p);
      const m = /^\/proc\/(\d+)\/maps$/.exec(p);
      if (m && mapsByPid.has(Number(m[1]))) return mapsByPid.get(Number(m[1]));
      throw procErr("ENOENT");
    },
    readlink: (p) => {
      if (p === "/proc/200/fd/3") return "/work/shared.bin (deleted)";
      throw procErr("ENOENT");
    },
    stat: (p) => {
      // Open fd for inode 222: logical size 0, allocated blocks 1024 (= 512 KB)
      if (p === "/proc/200/fd/3") return { isFile: () => true, nlink: 0, dev: allowedDev, ino: 222, size: 0, blocks: 1024 };
      // Two readable map_files entries for inode 333: max(32 KB, 96 KB) = 96 KB
      if (p === "/proc/200/map_files/7fff00200000-7fff00208000") {
        return { isFile: () => true, nlink: 0, dev: allowedDev, ino: 333, size: 32 * 1024, blocks: 64 };
      }
      if (p === "/proc/200/map_files/7fff00210000-7fff00218000") {
        return { isFile: () => true, nlink: 0, dev: allowedDev, ino: 333, size: 96 * 1024, blocks: 192 };
      }
      // Readable map_files for inode 666: unmapped tail + fallocate blocks -> 300 KB
      if (p === "/proc/200/map_files/7fff00600000-7fff00620000") {
        return { isFile: () => true, nlink: 0, dev: allowedDev, ino: 666, size: 100 * 1024, blocks: 600 };
      }
      // Still-linked file literally ending in " (deleted)" -> nlink !== 0, skipped
      if (p === "/proc/200/map_files/7fff00700000-7fff00710000") {
        return { isFile: () => true, nlink: 1, dev: allowedDev, ino: 777, size: 64 * 1024, blocks: 128 };
      }
      // Simulate unprivileged host EPERM on map_files for PID 100
      if (p.startsWith("/proc/100/map_files/")) throw procErr("EPERM");
      throw procErr("ENOENT");
    },
    lstat: () => ({ uid: 1000 }),
  });

  // Expected: 512 KB (222 via fd blocks in PID 200, deduped!) + 96 KB (333 max of two maps) + 300 KB (666 via map_files)
  assert.equal(res.unreadable, 0);
  assert.equal(res.bytes, (512 + 96 + 300) * 1024);
  assert.notEqual(allowedDev, otherDev);

  // H1: EPERM on map_files for a deleted mapping on allowedDevs NOT in fdInodes must fail closed
  // even when only a single 4096-byte page at offset 0 is mapped.
  const closedFdRes = scanSandboxDeletedBytes(100, "1000", new Set([allowedDev]), {
    platform: "linux",
    procRoot: "/proc",
    myUid: 1000,
    readdir: (p) => (p === "/proc" ? ["100"] : p === "/proc/100/fd" ? [] : []),
    readFile: (p) => {
      if (p === "/proc/100/stat") return makeStatLine(100, 1, "1000");
      if (p === "/proc/100/maps") {
        return "7fff00000000-7fff00001000 rw-s 00000000 fc:00 111                        /work/a.bin (deleted)";
      }
      throw procErr("ENOENT");
    },
    readlink: () => { throw procErr("ENOENT"); },
    stat: (p) => {
      if (p.startsWith("/proc/100/map_files/")) throw procErr("EPERM");
      throw procErr("ENOENT");
    },
    lstat: () => ({ uid: 1000 }),
  });
  assert.equal(closedFdRes.unreadable >= 1, true);

  // ENOENT/ESRCH on map_files (mapping/process gone) does not fail closed.
  const goneRes = scanSandboxDeletedBytes(100, "1000", new Set([allowedDev]), {
    platform: "linux",
    procRoot: "/proc",
    myUid: 1000,
    readdir: (p) => (p === "/proc" ? ["100"] : p === "/proc/100/fd" ? [] : []),
    readFile: (p) => {
      if (p === "/proc/100/stat") return makeStatLine(100, 1, "1000");
      if (p === "/proc/100/maps") {
        return "7fff00000000-7fff00001000 rw-s 00000000 fc:00 111                        /work/a.bin (deleted)";
      }
      throw procErr("ENOENT");
    },
    readlink: () => { throw procErr("ENOENT"); },
    stat: () => { throw procErr("ENOENT"); },
    lstat: () => ({ uid: 1000 }),
  });
  assert.equal(goneRes.unreadable, 0);
  assert.equal(goneRes.bytes, 0);
});

test("Hub764: unreadable /proc stat, fd, and maps on live processes fail closed; ENOENT/zombie do not", () => {
  const allowedDev = linuxMakeDev(0xfc, 0x00);
  const makeStatLine = (pid, ppid, starttime, state = "S", flags = 0) =>
    `${pid} (proc) ${state} ${ppid} ${pid} ${pid} 0 0 ${flags} 0 0 0 0 0 0 0 0 0 0 0 0 ${starttime} 0 0`;
  const procErr = (code) => Object.assign(new Error(code), { code });
  const baseOpts = {
    platform: "linux",
    procRoot: "/proc",
    myUid: 1000,
    readlink: () => { throw procErr("ENOENT"); },
    stat: () => { throw procErr("ENOENT"); },
    lstat: () => ({ uid: 1000 }),
  };

  // 1) Unreadable root /proc/<pid>/stat (EACCES)
  assert.equal(
    scanSandboxDeletedBytes(100, "1000", new Set([allowedDev]), {
      ...baseOpts,
      readdir: () => ["100"],
      readFile: () => { throw procErr("EACCES"); },
    }).unreadable > 0,
    true,
  );

  // 2) Malformed root /proc/<pid>/stat
  assert.equal(
    scanSandboxDeletedBytes(100, "1000", new Set([allowedDev]), {
      ...baseOpts,
      readdir: () => ["100"],
      readFile: () => "100 (broken",
    }).unreadable > 0,
    true,
  );

  // 3) Gone root /proc/<pid>/stat (ENOENT) -> NOT an error
  assert.equal(
    scanSandboxDeletedBytes(100, "1000", new Set([allowedDev]), {
      ...baseOpts,
      readdir: () => [],
      readFile: () => { throw procErr("ENOENT"); },
    }).unreadable,
    0,
  );

  // 4) Unreadable /proc/<pid>/fd (EACCES) on live process -> error
  assert.equal(
    scanSandboxDeletedBytes(100, "1000", new Set([allowedDev]), {
      ...baseOpts,
      readdir: (p) => {
        if (p === "/proc") return ["100"];
        if (p === "/proc/100/fd") throw procErr("EACCES");
        return [];
      },
      readFile: (p) => (p === "/proc/100/stat" ? makeStatLine(100, 1, "1000", "S") : ""),
    }).unreadable > 0,
    true,
  );

  // 5) Unreadable /proc/<pid>/fd (EACCES) when process turned zombie between scans -> NOT an error
  let statReads = 0;
  assert.equal(
    scanSandboxDeletedBytes(100, "1000", new Set([allowedDev]), {
      ...baseOpts,
      readdir: (p) => {
        if (p === "/proc") return ["100", "200"];
        if (p === "/proc/100/fd") return [];
        if (p === "/proc/200/fd") throw procErr("EACCES");
        return [];
      },
      readFile: (p) => {
        if (p === "/proc/100/stat") return makeStatLine(100, 1, "1000", "S");
        if (p === "/proc/200/stat") {
          statReads += 1;
          // Alive on walk (read 1), zombie when re-checked after fd EACCES (read 2)
          return makeStatLine(200, 100, "1010", statReads <= 1 ? "S" : "Z");
        }
        return "";
      },
    }).unreadable,
    0,
  );

  // 6) Unreadable /proc/<pid>/maps (EACCES) on live process -> error
  assert.equal(
    scanSandboxDeletedBytes(100, "1000", new Set([allowedDev]), {
      ...baseOpts,
      readdir: (p) => (p === "/proc" ? ["100"] : []),
      readFile: (p) => {
        if (p === "/proc/100/stat") return makeStatLine(100, 1, "1000", "S");
        if (p === "/proc/100/maps") throw procErr("EACCES");
        return "";
      },
    }).unreadable > 0,
    true,
  );

  // 7) Unreadable /proc/<pid>/fd/<n> readlink (EACCES) on live process -> error
  assert.equal(
    scanSandboxDeletedBytes(100, "1000", new Set([allowedDev]), {
      ...baseOpts,
      readdir: (p) => (p === "/proc" ? ["100"] : p === "/proc/100/fd" ? ["5"] : []),
      readFile: (p) => (p === "/proc/100/stat" ? makeStatLine(100, 1, "1000", "S") : ""),
      readlink: () => { throw procErr("EACCES"); },
    }).unreadable > 0,
    true,
  );

  // 8) Unreadable /proc/<otherUidPid>/stat (EACCES) is ignored; same-UID is treated as failure
  assert.equal(
    scanSandboxDeletedBytes(100, "1000", new Set([allowedDev]), {
      ...baseOpts,
      readdir: (p) => (p === "/proc" ? ["100", "999"] : []),
      readFile: (p) => {
        if (p === "/proc/100/stat") return makeStatLine(100, 1, "1000", "S");
        if (p === "/proc/999/stat") throw procErr("EACCES");
        return "";
      },
      lstat: (p) => ({ uid: p === "/proc/999" ? 0 : 1000 }),
    }).unreadable,
    0,
  );
  assert.equal(
    scanSandboxDeletedBytes(100, "1000", new Set([allowedDev]), {
      ...baseOpts,
      readdir: (p) => (p === "/proc" ? ["100", "999"] : []),
      readFile: (p) => {
        if (p === "/proc/100/stat") return makeStatLine(100, 1, "1000", "S");
        if (p === "/proc/999/stat") throw procErr("EACCES");
        return "";
      },
      lstat: () => ({ uid: 1000 }),
    }).unreadable > 0,
    true,
  );

  // 9) Unreadable /proc dir -> error
  assert.equal(
    scanSandboxDeletedBytes(100, "1000", new Set([allowedDev]), {
      ...baseOpts,
      readdir: () => { throw procErr("EACCES"); },
      readFile: (p) => (p === "/proc/100/stat" ? makeStatLine(100, 1, "1000", "S") : ""),
    }).unreadable > 0,
    true,
  );

  // 10) Missing rootStartTime while rootPid is alive -> error
  assert.equal(
    scanSandboxDeletedBytes(process.pid, null, new Set([allowedDev]), baseOpts).unreadable > 0,
    true,
  );

  // 11) EACCES on /proc/<pid>/{fd,maps} while process is in do_exit() (PF_EXITING set, state still R)
  // or dead (state X) -> NOT an error; live children of that exiting parent are still scanned.
  const pfExiting = 0x0040000c; // PF_RANDOMIZE | PF_EXITING (0x4) | 0x8
  const exitingParentRes = scanSandboxDeletedBytes(100, "1000", new Set([allowedDev]), {
    ...baseOpts,
    readdir: (p) => {
      if (p === "/proc") return ["100", "200", "300"];
      if (p === "/proc/100/fd") return [];
      if (p === "/proc/200/fd") throw procErr("EACCES");
      if (p === "/proc/300/fd") return ["3"];
      return [];
    },
    readFile: (p) => {
      if (p === "/proc/100/stat") return makeStatLine(100, 1, "1000", "S");
      if (p === "/proc/200/stat") return makeStatLine(200, 100, "1010", "R", pfExiting);
      if (p === "/proc/300/stat") return makeStatLine(300, 200, "1020", "S", 0x00400000);
      if (p === "/proc/200/maps") throw procErr("EACCES");
      return "";
    },
    readlink: (p) => {
      if (p === "/proc/300/fd/3") return "/work/child-del.bin (deleted)";
      throw procErr("ENOENT");
    },
    stat: (p) => {
      if (p === "/proc/300/fd/3") return { isFile: () => true, nlink: 0, dev: allowedDev, ino: 888, size: 4096, blocks: 8 };
      throw procErr("ENOENT");
    },
  });
  assert.equal(exitingParentRes.unreadable, 0);
  assert.equal(exitingParentRes.bytes, 4096);

  // 12) EACCES on /proc/<pid>/fd for a live non-exiting process (PF_RANDOMIZE without PF_EXITING) -> still fails closed
  assert.equal(
    scanSandboxDeletedBytes(100, "1000", new Set([allowedDev]), {
      ...baseOpts,
      readdir: (p) => (p === "/proc" ? ["100", "200"] : p === "/proc/200/fd" ? (() => { throw procErr("EACCES"); })() : []),
      readFile: (p) => {
        if (p === "/proc/100/stat") return makeStatLine(100, 1, "1000", "S");
        if (p === "/proc/200/stat") return makeStatLine(200, 100, "1010", "R", 0x00400000);
        return "";
      },
    }).unreadable > 0,
    true,
  );
});

test("Hub764/L2: fallback /proc walk reports distinct GODOT_DISK_CHECK_FAILED on unlinked closed-fd mmap and PR_SET_DUMPABLE=0", async (t) => {
  if (!existsSync("/usr/bin/python3")) return;
  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeTemplates(tplRoot, "4.8.dev7");

  // Case 1: unlinked file larger than cap kept alive only via a single 4096-byte page mmap at offset 0
  // (using libc.mmap directly so no dup fd stays open, unlike Python's mmap.mmap())
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const { spawn } = require("node:child_process");
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      const py = [
        "import ctypes, os, time",
        "libc = ctypes.CDLL('libc.so.6', use_errno=True)",
        "libc.mmap.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_longlong]",
        "libc.mmap.restype = ctypes.c_void_p",
        "fd = os.open('/work/mapped.bin', os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o600)",
        "os.write(fd, b'm' * (512 * 1024))",
        "addr = libc.mmap(None, 4096, 1, 1, fd, 0)",
        "assert addr != ctypes.c_void_p(-1).value",
        "os.close(fd)",
        "os.unlink('/work/mapped.bin')",
        "time.sleep(5)",
      ].join("\\n");
      const child = spawn("/usr/bin/python3", ["-c", py], { stdio: "ignore" });
      child.on("error", () => process.exit(2));
      setInterval(() => {}, 1000);
    }
  `);
  await assert.rejects(
    buildGodotWeb(proj, {}, {
      engineDirs: [binDir],
      templatesRoot: tplRoot,
      maxScratchBytes: 128 * 1024,
      diskCheckIntervalMs: 200,
      timeoutMs: 5000,
      useTmpfsScratch: false,
    }),
    { code: "GODOT_DISK_CHECK_FAILED", message: "The build was stopped because its disk-space check could not verify running processes." },
  );

  // Case 2: PR_SET_DUMPABLE=0 makes /proc/<pid>/fd and /proc/<pid>/maps EACCES on a live sandbox process
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const { spawn } = require("node:child_process");
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      const py = [
        "import ctypes, time",
        "libc = ctypes.CDLL('libc.so.6')",
        "assert libc.prctl(4, 0, 0, 0, 0) == 0",
        "time.sleep(5)",
      ].join("\\n");
      const child = spawn("/usr/bin/python3", ["-c", py], { stdio: "ignore" });
      child.on("error", () => process.exit(2));
      setInterval(() => {}, 1000);
    }
  `);
  await assert.rejects(
    buildGodotWeb(proj, {}, {
      engineDirs: [binDir],
      templatesRoot: tplRoot,
      maxScratchBytes: 128 * 1024,
      diskCheckIntervalMs: 50,
      timeoutMs: 5000,
      useTmpfsScratch: false,
    }),
    { code: "GODOT_DISK_CHECK_FAILED", message: "The build was stopped because its disk-space check could not verify running processes." },
  );
});

test("Hub832 M1: kernel-bounded tmpfs enforces cap against unlinked closed-fd mmap, fallocate -n, SCM_RIGHTS, and allows PR_SET_DUMPABLE=0", async (t) => {
  assert.equal(await canUseBwrapTmpfsSize(), true, "expected bwrap --size --tmpfs support on Linux host");
  if (!existsSync("/usr/bin/python3")) return;
  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeTemplates(tplRoot, "4.8.dev7");

  // 1) Unlinked closed-fd mmap > maxScratchBytes hits kernel ENOSPC / GODOT_DISK_LIMIT in tmpfs mode
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const { spawn } = require("node:child_process");
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      const py = [
        "import ctypes, os, time",
        "libc = ctypes.CDLL('libc.so.6', use_errno=True)",
        "libc.mmap.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_longlong]",
        "libc.mmap.restype = ctypes.c_void_p",
        "fd = os.open('/work/mapped.bin', os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o600)",
        "os.write(fd, b'm' * (512 * 1024))",
        "addr = libc.mmap(None, 4096, 1, 1, fd, 0)",
        "assert addr != ctypes.c_void_p(-1).value",
        "os.close(fd)",
        "os.unlink('/work/mapped.bin')",
        "time.sleep(5)",
      ].join("\\n");
      const child = spawn("/usr/bin/python3", ["-c", py], { stdio: "ignore" });
      child.on("error", () => process.exit(2));
      setInterval(() => {}, 1000);
    }
  `);
  await assert.rejects(
    buildGodotWeb(proj, {}, {
      engineDirs: [binDir],
      templatesRoot: tplRoot,
      maxScratchBytes: 128 * 1024,
      diskCheckIntervalMs: 50,
      timeoutMs: 5000,
    }),
    { code: "GODOT_DISK_LIMIT", message: "The build used too much disk space and was stopped." },
  );

  // 2) fallocate -n past maxScratchBytes fails with ENOSPC at the kernel level in tmpfs mode
  if (existsSync("/usr/bin/fallocate")) {
    const fallocReport = join(proj, ".vs-godot-dist", ".falloc.json");
    writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
      const fs = require("node:fs");
      const path = require("node:path");
      const { spawnSync } = require("node:child_process");
      const args = process.argv.slice(2);
      if (args.includes("--export-release")) {
        fs.closeSync(fs.openSync("/work/falloc.bin", "w"));
        const r = spawnSync("/usr/bin/fallocate", ["-n", "-l", "1M", "/work/falloc.bin"], { encoding: "utf8" });
        const st = fs.statSync("/work/falloc.bin");
        const outHtml = args[args.length - 1];
        const outDir = path.dirname(outHtml);
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, ".falloc.json"), JSON.stringify({ status: r.status, stderr: r.stderr, size: st.size, blocks: st.blocks }));
        fs.writeFileSync(outHtml, "<!doctype html><head></head>");
      }
    `);
    await buildGodotWeb(proj, {}, {
      engineDirs: [binDir],
      templatesRoot: tplRoot,
      maxScratchBytes: 128 * 1024,
      timeoutMs: 5000,
    });
    const fr = JSON.parse(readFileSync(fallocReport, "utf8"));
    assert.notEqual(fr.status, 0, "fallocate -n must fail inside bounded tmpfs");
    assert.match(fr.stderr, /No space left on device/i);
    assert.equal(fr.blocks, 0);
    rmSync(join(proj, ".vs-godot-dist"), { recursive: true, force: true });
  }

  // 3) SCM_RIGHTS passed unlinked fd cannot grow past kernel tmpfs size even under PR_SET_DUMPABLE=0
  const scmReport = join(proj, ".vs-godot-dist", ".scm.json");
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const fs = require("node:fs");
    const path = require("node:path");
    const { spawnSync } = require("node:child_process");
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      const py = [
        "import array, ctypes, errno, json, os, socket",
        "libc = ctypes.CDLL('libc.so.6')",
        "libc.prctl(4, 0, 0, 0, 0)",
        "s1, s2 = socket.socketpair()",
        "fd = os.open('/work/scm.bin', os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o600)",
        "os.unlink('/work/scm.bin')",
        "s1.sendmsg([b'x'], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [fd]))])",
        "os.close(fd)",
        "_, ancdata, _, _ = s2.recvmsg(1, socket.CMSG_SPACE(array.array('i', [0]).itemsize))",
        "arr = array.array('i'); arr.frombytes(ancdata[0][2][:arr.itemsize])",
        "rfd = arr[0]",
        "written = 0; err = None",
        "try:",
        "    for _ in range(16):",
        "        written += os.write(rfd, b's' * (64 * 1024))",
        "except OSError as e:",
        "    err = errno.errorcode.get(e.errno, str(e.errno))",
        "os.close(rfd); s1.close(); s2.close()",
        "print(json.dumps({'written': written, 'err': err}))",
      ].join("\\n");
      const r = spawnSync("/usr/bin/python3", ["-c", py], { encoding: "utf8" });
      const outHtml = args[args.length - 1];
      const outDir = path.dirname(outHtml);
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, ".scm.json"), r.stdout.trim() || "{}");
      fs.writeFileSync(outHtml, "<!doctype html><head></head>");
    }
  `);
  await buildGodotWeb(proj, {}, {
    engineDirs: [binDir],
    templatesRoot: tplRoot,
    maxScratchBytes: 128 * 1024,
    timeoutMs: 5000,
  });
  const sr = JSON.parse(readFileSync(scmReport, "utf8"));
  assert.equal(sr.err, "ENOSPC", "SCM_RIGHTS unlinked fd must hit kernel ENOSPC");
  assert.ok(sr.written <= 128 * 1024, `expected written <= 128KB, got ${sr.written}`);
});

test("Hub832 L1: parseMountInfo and resolveAllowedDevs handle btrfs subvolume anon_dev vs s_dev mismatch", () => {
  const btrfsSubvolDev = linuxMakeDev(0, 42);
  const btrfsSbDev = linuxMakeDev(0, 25);
  const mountinfo = [
    "48 1 252:0 / / rw,relatime shared:1 - ext4 /dev/mapper/root rw",
    "91 48 0:25 /@home /home/my\\040user rw,relatime shared:2 - btrfs /dev/nvme0n1p2 rw,subvol=/@home",
    "92 91 0:25 /@proj /home/my\\040user/proj/sub rw,relatime shared:3 - btrfs /dev/nvme0n1p2 rw,subvol=/@proj",
  ].join("\n");

  const parsed = parseMountInfo(mountinfo);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[1].mountPoint, "/home/my user");
  assert.equal(parsed[1].fsType, "btrfs");
  assert.equal(parsed[1].dev, btrfsSbDev);

  const subDev = linuxMakeDev(0, 43);
  const devInfo = resolveAllowedDevs(["/home/my user/proj"], {
    mountinfoText: mountinfo,
    stat: (p) => {
      if (p === "/home/my user/proj") return { dev: btrfsSubvolDev };
      if (p === "/home/my user/proj/sub") return { dev: subDev };
      throw new Error("unexpected stat " + p);
    },
  });
  assert.equal(devInfo.devs.has(btrfsSubvolDev), true, "subvolume anon_dev included");
  assert.equal(devInfo.devs.has(btrfsSbDev), true, "btrfs mountinfo s_dev included");
  assert.equal(devInfo.devs.has(subDev), true, "nested btrfs submount anon_dev included");
  assert.equal(devInfo.btrfsDevInfo?.btrfsSbDevs.has(btrfsSbDev), true);
  assert.equal(devInfo.btrfsDevInfo?.devToSb.get(btrfsSubvolDev), btrfsSbDev);

  const makeStatLine = (pid, ppid, starttime, state = "S") =>
    `${pid} (node) ${state} ${ppid} ${pid} ${pid} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 ${starttime} 0 0`;
  const procErr = (code) => Object.assign(new Error(code), { code });

  // Open fd on btrfs subvolume (dev 0:42, ino 222) + mmap reported with s_dev (0:25, ino 222) + map_files EPERM:
  // must NOT falsely fail closed and must count the open fd once.
  const openBtrfsRes = scanSandboxDeletedBytes(100, "1000", devInfo.devs, {
    platform: "linux",
    procRoot: "/proc",
    myUid: 1000,
    btrfsDevInfo: devInfo.btrfsDevInfo,
    readdir: (p) => (p === "/proc" ? ["100"] : p === "/proc/100/fd" ? ["3"] : []),
    readFile: (p) => {
      if (p === "/proc/100/stat") return makeStatLine(100, 1, "1000");
      if (p === "/proc/100/maps") {
        return "7fff00100000-7fff00140000 rw-s 00000000 00:19 222                        /work/shared.bin (deleted)";
      }
      throw procErr("ENOENT");
    },
    readlink: (p) => (p === "/proc/100/fd/3" ? "/work/shared.bin (deleted)" : (() => { throw procErr("ENOENT"); })()),
    stat: (p) => {
      if (p === "/proc/100/fd/3") return { isFile: () => true, nlink: 0, dev: btrfsSubvolDev, ino: 222, size: 64 * 1024, blocks: 128 };
      if (p.startsWith("/proc/100/map_files/")) throw procErr("EPERM");
      throw procErr("ENOENT");
    },
    lstat: () => ({ uid: 1000 }),
  });
  assert.equal(openBtrfsRes.unreadable, 0);
  assert.equal(openBtrfsRes.bytes, 64 * 1024);

  // Truly closed-fd deleted mapping on btrfs (ino 333, NOT in open fds) + map_files EPERM: STILL fails closed.
  const closedBtrfsRes = scanSandboxDeletedBytes(100, "1000", devInfo.devs, {
    platform: "linux",
    procRoot: "/proc",
    myUid: 1000,
    btrfsDevInfo: devInfo.btrfsDevInfo,
    readdir: (p) => (p === "/proc" ? ["100"] : p === "/proc/100/fd" ? [] : []),
    readFile: (p) => {
      if (p === "/proc/100/stat") return makeStatLine(100, 1, "1000");
      if (p === "/proc/100/maps") {
        return "7fff00100000-7fff00140000 rw-s 00000000 00:19 333                        /work/closed.bin (deleted)";
      }
      throw procErr("ENOENT");
    },
    readlink: () => { throw procErr("ENOENT"); },
    stat: (p) => {
      if (p.startsWith("/proc/100/map_files/")) throw procErr("EPERM");
      throw procErr("ENOENT");
    },
    lstat: () => ({ uid: 1000 }),
  });
  assert.equal(closedBtrfsRes.unreadable >= 1, true);
});

test("Hub832 M1: bounded tar extractor rejects traversal, skips symlinks, and enforces maxOutputBytes", (t) => {
  const { proj } = makeWorkspace(t);
  const makeTarHeader = (name, size, typeFlag = "0") => {
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, Math.min(100, name.length), "utf8");
    hdr.write("0000644\0", 100, 8, "ascii");
    hdr.write("0001750\0", 108, 8, "ascii");
    hdr.write("0001750\0", 116, 8, "ascii");
    hdr.write(size.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    hdr.write("00000000000\0", 136, 12, "ascii");
    hdr.fill(0x20, 148, 156);
    hdr[156] = typeFlag.charCodeAt(0);
    hdr.write("ustar\0", 257, 6, "ascii");
    hdr.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    hdr.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    return hdr;
  };
  const eof = Buffer.alloc(1024, 0);

  // 1) Path traversal rejected
  const stageTrav = join(proj, "s-trav");
  mkdirSync(stageTrav);
  const exTrav = createBoundedTarExtractor(stageTrav, 4096);
  exTrav.push(Buffer.concat([Buffer.from("OK\n"), makeTarHeader("../evil.txt", 4), Buffer.alloc(512, 0x41), eof]));
  exTrav.finish();
  assert.equal(exTrav.tarError?.message, "TAR_UNSAFE_PATH");

  // 2) Symlink skipped without creating on host
  const stageSym = join(proj, "s-sym");
  mkdirSync(stageSym);
  const exSym = createBoundedTarExtractor(stageSym, 8192);
  exSym.push(Buffer.concat([Buffer.from("OK\n"), makeTarHeader("link.gz", 0, "2"), makeTarHeader("index.html", 5, "0"), Buffer.concat([Buffer.from("hello"), Buffer.alloc(507)]), eof]));
  exSym.finish();
  assert.equal(exSym.tarError, null);
  assert.equal(existsSync(join(stageSym, "link.gz")), false);
  assert.equal(readFileSync(join(stageSym, "index.html"), "utf8"), "hello");

  // 3) maxOutputBytes enforced
  const stageBig = join(proj, "s-big");
  mkdirSync(stageBig);
  const exBig = createBoundedTarExtractor(stageBig, 10);
  exBig.push(Buffer.concat([Buffer.from("OK\n"), makeTarHeader("big.bin", 16, "0"), Buffer.alloc(512, 0x42), eof]));
  exBig.finish();
  assert.equal(exBig.outputTooLarge, true);
});

test("Hub848 H1: tar extractor rejects/bounds trailing data after EOF without O(N^2) buffering", (t) => {
  const { proj } = makeWorkspace(t);
  const eof = Buffer.alloc(1024, 0);

  // 1) Non-zero trailing junk after EOF fails immediately with TAR_TRAILING_DATA
  const stageJunk = join(proj, "s-junk");
  mkdirSync(stageJunk);
  const exJunk = createBoundedTarExtractor(stageJunk, 1024 * 1024);
  const t0 = performance.now();
  const junkChunk = Buffer.alloc(64 * 1024, 0x41);
  exJunk.push(Buffer.concat([Buffer.from("OK\n"), eof]));
  for (let i = 0; i < 64; i++) {
    exJunk.push(junkChunk);
    if (exJunk.shouldAbort) break;
  }
  const elapsedJunk = performance.now() - t0;
  exJunk.finish();
  assert.equal(exJunk.tarError?.message, "TAR_TRAILING_DATA");
  assert.equal(exJunk.shouldAbort, true);
  assert.ok(elapsedJunk < 50, `expected <50ms, got ${elapsedJunk.toFixed(2)}ms`);

  // 2) Excessive trailing zero padding (>64 KiB) fails quickly with GODOT_OUTPUT_TOO_LARGE
  const stageZeros = join(proj, "s-zeros");
  mkdirSync(stageZeros);
  const exZeros = createBoundedTarExtractor(stageZeros, 1024 * 1024);
  const t1 = performance.now();
  const zeroChunk = Buffer.alloc(16 * 1024, 0);
  exZeros.push(Buffer.concat([Buffer.from("OK\n"), eof]));
  let pushes = 0;
  for (let i = 0; i < 1000; i++) {
    exZeros.push(zeroChunk);
    pushes += 1;
    if (exZeros.shouldAbort) break;
  }
  const elapsedZeros = performance.now() - t1;
  exZeros.finish();
  assert.equal(exZeros.outputTooLarge, true);
  assert.equal(exZeros.tarError?.message, "GODOT_OUTPUT_TOO_LARGE");
  assert.ok(pushes <= 6, `expected abort within 6 chunks, took ${pushes}`);
  assert.ok(elapsedZeros < 50, `expected <50ms, got ${elapsedZeros.toFixed(2)}ms`);
});

test("Hub848 M1: tar extractor charges metadata per dir/file and enforces maxOutputEntries", (t) => {
  const { proj } = makeWorkspace(t);
  const makeTarHeader = (name, size, typeFlag = "0") => {
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, Math.min(100, name.length), "utf8");
    hdr.write("0000755\0", 100, 8, "ascii");
    hdr.write("0001750\0", 108, 8, "ascii");
    hdr.write("0001750\0", 116, 8, "ascii");
    hdr.write(size.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    hdr.write("00000000000\0", 136, 12, "ascii");
    hdr.fill(0x20, 148, 156);
    hdr[156] = typeFlag.charCodeAt(0);
    hdr.write("ustar\0", 257, 6, "ascii");
    hdr.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    hdr.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    return hdr;
  };
  const eof = Buffer.alloc(1024, 0);

  // 1) Many directory entries trip maxOutputBytes via 4 KiB per-entry metadata cost before creating extra dirs
  const stageDirs = join(proj, "s-dirs");
  mkdirSync(stageDirs);
  const exDirs = createBoundedTarExtractor(stageDirs, 16 * 1024); // allows 4 dirs (4 * 4096 = 16384)
  const parts = [Buffer.from("OK\n")];
  for (let i = 0; i < 20; i++) parts.push(makeTarHeader(`d${i}/`, 0, "5"));
  parts.push(eof);
  exDirs.push(Buffer.concat(parts));
  exDirs.finish();
  assert.equal(exDirs.outputTooLarge, true);
  assert.equal(exDirs.tarError?.message, "GODOT_OUTPUT_TOO_LARGE");
  assert.equal(readdirSync(stageDirs).length, 4, "5th directory must not be created once metadata cap trips");

  // 2) Implicit nested parent directories created by a single file path are also charged
  const stageNested = join(proj, "s-nested");
  mkdirSync(stageNested);
  const exNested = createBoundedTarExtractor(stageNested, 12 * 1024); // room for 3 entries max
  exNested.push(Buffer.concat([Buffer.from("OK\n"), makeTarHeader("a/b/c/d/file.txt", 0, "0"), eof]));
  exNested.finish();
  assert.equal(exNested.outputTooLarge, true);

  // 3) maxOutputEntries caps entry count even when maxOutputBytes is huge
  const stageCount = join(proj, "s-count");
  mkdirSync(stageCount);
  const exCount = createBoundedTarExtractor(stageCount, 1024 * 1024 * 1024, { maxOutputEntries: 5 });
  const cParts = [Buffer.from("OK\n")];
  for (let i = 0; i < 10; i++) cParts.push(makeTarHeader(`e${i}/`, 0, "5"));
  cParts.push(eof);
  exCount.push(Buffer.concat(cParts));
  exCount.finish();
  assert.equal(exCount.outputTooLarge, true);
  assert.equal(readdirSync(stageCount).length, 5, "only 5 directories may be created under maxOutputEntries=5");
});

test("Hub848 M2: sandbox root, /opt/godot, and /dev are read-only and /dev/shm is size-bounded while /work and /tmp stay writable", async (t) => {
  const { proj, binDir, tplRoot } = makeWorkspace(t);
  writeFileSync(join(proj, "project.godot"), '[application]\nconfig/features=PackedStringArray("4.8")\n');
  writeTemplates(tplRoot, "4.8.dev7");
  const report = join(proj, ".vs-godot-dist", ".ro-report.json");
  writeStubEngine(binDir, "Godot_v4.8-dev7_linux.x86_64", `
    const fs = require("node:fs");
    const path = require("node:path");
    const args = process.argv.slice(2);
    if (args.includes("--export-release")) {
      const tryWrite = (p, data) => {
        try { fs.writeFileSync(p, data); return "ok"; }
        catch (err) { return err.code || err.message; }
      };
      const shmStat = fs.statfsSync("/dev/shm");
      const res = {
        root: tryWrite("/x", "no"),
        optGodot: tryWrite("/opt/godot/x", "no"),
        dev: tryWrite("/dev/x", "no"),
        devNull: tryWrite("/dev/null", "ok"),
        devShmBig: tryWrite("/dev/shm/big", Buffer.alloc(256 * 1024, 0x58)),
        devShmTotalBytes: shmStat.blocks * shmStat.bsize,
        work: tryWrite("/work/.ok", "ok"),
        tmp: tryWrite("/tmp/.ok", "ok"),
      };
      const outHtml = args[args.length - 1];
      const outDir = path.dirname(outHtml);
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, ".ro-report.json"), JSON.stringify(res));
      fs.writeFileSync(outHtml, "<!doctype html><head></head>");
    }
  `);
  await buildGodotWeb(proj, {}, {
    engineDirs: [binDir],
    templatesRoot: tplRoot,
    devShmBytes: 64 * 1024,
    tmpfsBytes: 1024 * 1024,
  });
  const r = JSON.parse(readFileSync(report, "utf8"));
  assert.equal(r.root, "EROFS", "/ must be read-only");
  assert.equal(r.optGodot, "EROFS", "/opt/godot must be read-only");
  assert.equal(r.dev, "EROFS", "/dev must be read-only");
  assert.equal(r.devNull, "ok", "/dev/null must remain writable");
  assert.equal(r.devShmBig, "ENOSPC", "/dev/shm must enforce --size cap");
  assert.ok(r.devShmTotalBytes <= 64 * 1024, `expected /dev/shm <= 64 KiB, got ${r.devShmTotalBytes}`);
  assert.equal(r.work, "ok", "/work must stay writable");
  assert.equal(r.tmp, "ok", "/tmp must stay writable");
});

test("Hub848 M3: tar extractor tracks STAGE:import and STAGE:export progress lines", (t) => {
  const { proj } = makeWorkspace(t);
  const stageDir = join(proj, "s-stage");
  mkdirSync(stageDir);

  // EOF after STAGE:export preserves stage="export" with status=null
  const exOom = createBoundedTarExtractor(stageDir, 1024 * 1024);
  exOom.push(Buffer.from("STAGE:import\nSTAGE:exp"));
  assert.equal(exOom.stage, "import");
  exOom.push(Buffer.from("ort\n"));
  exOom.finish();
  assert.equal(exOom.stage, "export");
  assert.equal(exOom.status, null);
  assert.equal(exOom.tarError, null);

  // Duplicate STAGE:export is rejected as BAD_DRIVER_HEADER
  const exDup = createBoundedTarExtractor(stageDir, 1024 * 1024);
  exDup.push(Buffer.from("STAGE:export\nSTAGE:export\nOK\n"));
  assert.equal(exDup.tarError?.message, "BAD_DRIVER_HEADER");
  assert.equal(exDup.shouldAbort, true);

  // Progress lines followed by OK and EOF in one chunk succeed
  const exOk = createBoundedTarExtractor(stageDir, 1024 * 1024);
  exOk.push(Buffer.concat([Buffer.from("STAGE:import\nSTAGE:export\nOK\n"), Buffer.alloc(1024, 0)]));
  exOk.finish();
  assert.equal(exOk.stage, "export");
  assert.equal(exOk.status, "OK");
  assert.equal(exOk.tarError, null);
});

test("Hub848 M4: canUseBwrapTmpfsSize retries transient failures and caches definitive unsupported flag", async (t) => {
  const { outside } = makeWorkspace(t);
  const flagFile = join(outside, "flaky.flag");
  const flakyBwrap = join(outside, "flaky-bwrap");
  writeFileSync(flakyBwrap, [
    "#!/bin/sh",
    `if [ ! -f "${flagFile}" ]; then`,
    `  echo "ok" > "${flagFile}"`,
    "  exit 1",
    "fi",
    "exit 0",
    "",
  ].join("\n"));
  chmodSync(flakyBwrap, 0o755);

  const first = await canUseBwrapTmpfsSize(flakyBwrap);
  assert.equal(first, false, "transient failure returns false");
  const second = await canUseBwrapTmpfsSize(flakyBwrap);
  assert.equal(second, true, "transient failure must NOT be cached permanently");

  const counterFile = join(outside, "unsupported.count");
  const unsupportedBwrap = join(outside, "unsupported-bwrap");
  writeFileSync(unsupportedBwrap, [
    "#!/bin/sh",
    `echo x >> "${counterFile}"`,
    'echo "bwrap: Unknown option --size" >&2',
    "exit 1",
    "",
  ].join("\n"));
  chmodSync(unsupportedBwrap, 0o755);

  assert.equal(await canUseBwrapTmpfsSize(unsupportedBwrap), false);
  assert.equal(await canUseBwrapTmpfsSize(unsupportedBwrap), false);
  const calls = readFileSync(counterFile, "utf8").trim().split("\n").length;
  assert.equal(calls, 1, "definitive unsupported option error should be cached");
});
