import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  _getScanQueueState,
  handleDarkroomUsage,
  inspectProjectGuards,
  isCredentialFile,
  MAX_ACTIVE_SCANS,
  MAX_LINE_MATCHES,
  MAX_QUEUED_SCANS,
  parseGodotUidSidecar,
  SAFE_GIT_CONFIG_ARGS,
  safeGitEnv,
  scanDarkroomUsage,
} from "../server/darkroom-usage.mjs";
import { findRg, gitGrepArgs } from "../server/file-search.mjs";

const tmpRoot = process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(tmpRoot, { recursive: true });
const temp = mkdtempSync(join(tmpRoot, "darkroom-usage-"));
test.after(() => rmSync(temp, { recursive: true, force: true }));

const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function put(file, data = pngBytes) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return file;
}

async function serve(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options);
}

async function httpFixture(t) {
  const dir = mkdtempSync(join(temp, "proj-"));
  const sendJson = (res, status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  const req = await serve(t, (r, s) => handleDarkroomUsage(r, s, [dir], sendJson));
  const get = (params, options) => req("/__vibesquad/darkroom/usage?" + new URLSearchParams({ cwd: dir, project: "SampleApp", ...params }), options);
  const getRaw = (params, options) => req("/__vibesquad/darkroom/usage?" + new URLSearchParams({ cwd: dir, ...params }), options);
  return { dir, req, get, getRaw };
}

function makeFakeRg(name, body) {
  const scriptPath = join(temp, `${name}.mjs`);
  writeFileSync(scriptPath, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test("middleware gates /__vibesquad/darkroom/usage with the same owner auth as neighbouring Darkroom routes", async (t) => {
  const { createVibesquadMiddleware, isGatedRead } = await import("../server/vibesquad-api.mjs");
  const { ownerHeaders } = await import("./helpers/local-owner.mjs");
  const cwd = mkdtempSync(join(temp, "auth-proj-"));
  put(join(cwd, "assets", "hero.png"));
  put(join(cwd, "src", "App.tsx"), 'import hero from "../assets/hero.png";\n');

  const endpoint = "/__vibesquad/darkroom/usage";
  assert.equal(isGatedRead(endpoint, endpoint), true);

  const req = await serve(t, createVibesquadMiddleware(cwd));
  const url = `${endpoint}?${new URLSearchParams({ cwd, project: "SampleApp", path: "assets/hero.png" })}`;

  const anon = await req(url);
  assert.equal(anon.status, 403);
  assert.equal((await anon.json()).readOnly, true);

  const owned = await req(url, { headers: ownerHeaders() });
  assert.equal(owned.status, 200);
  const body = await owned.json();
  assert.equal(body.ok, true);
  assert.equal(body.state, "used");
  assert.equal(body.inGame, "yes");
  assert.equal(body.unused, false);
  assert.equal(body.truncated, false);
  assert.equal(body.incomplete, false);
  assert.deepEqual(body.usedBy.map((u) => [u.file, u.line, u.matchKind, u.kind]), [["src/App.tsx", 1, "import", "game"]]);

  const post = await req(url, { method: "POST", headers: ownerHeaders() });
  assert.equal(post.status, 405);
});

for (const engineMode of [
  ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
  { label: "git-grep", rg: null },
]) {
  test(`Godot references: res://, .tscn, .tres, .gd, project.godot, and .import uid:// (${engineMode.label})`, async () => {
    const cwd = mkdtempSync(join(temp, `godot-${engineMode.label}-`));
    put(join(cwd, "project.godot"), '[application]\nconfig/icon="res://art/hero.png"\n');
    put(join(cwd, "art", "hero.png"));
    put(join(cwd, "art", "hero.png.import"), [
      "[remap]",
      'importer="texture"',
      'uid="uid://c8x4k2m9abcde"',
      "",
      "[deps]",
      'source_file="res://art/hero.png"',
    ].join("\n"));
    put(join(cwd, "scenes", "main.tscn"), [
      "[gd_scene load_steps=2 format=3]",
      '[ext_resource type="Texture2D" uid="uid://c8x4k2m9abcde" path="res://art/hero.png" id="1_a"]',
    ].join("\n"));
    put(join(cwd, "resources", "card.tres"), [
      "[gd_resource type=\"Resource\" format=3]",
      '[ext_resource type="Texture2D" uid="uid://c8x4k2m9abcde" id="1_b"]',
    ].join("\n"));
    put(join(cwd, "scripts", "player.gd"), [
      "extends Node2D",
      'const TEX = preload("res://art/hero.png")',
    ].join("\n"));

    const res = await scanDarkroomUsage(cwd, "art/hero.png", { rg: engineMode.rg });
    assert.equal(res.ok, true);
    assert.equal(res.uid, "uid://c8x4k2m9abcde");
    assert.equal(res.unused, false);
    assert.equal(res.truncated, false);
    assert.deepEqual(
      res.usedBy.map(({ file, line, matchKind }) => ({ file, line, matchKind })),
      [
        { file: "project.godot", line: 2, matchKind: "godot-res" },
        { file: "resources/card.tres", line: 2, matchKind: "godot-uid" },
        { file: "scenes/main.tscn", line: 2, matchKind: "godot-uid" },
        { file: "scripts/player.gd", line: 2, matchKind: "godot-res" },
      ],
    );
    // Self .import must never be counted as a usage.
    assert.equal(res.usedBy.some((u) => u.file.endsWith(".import")), false);
  });

  test(`Web references: React/TS imports, CSS url(), HTML src, JSON manifest, and same-basename disambiguation (${engineMode.label})`, async () => {
    const cwd = mkdtempSync(join(temp, `web-${engineMode.label}-`));
    put(join(cwd, "src", "assets", "logo.png"));
    put(join(cwd, "src", "other", "logo.png"));
    put(join(cwd, "public", "icons", "badge.svg"), "<svg/>");

    put(join(cwd, "src", "components", "Header.tsx"), 'import logo from "../assets/logo.png";\nexport const H = () => <img src={logo} />;\n');
    put(join(cwd, "src", "pages", "Home.ts"), 'import logo from "@/assets/logo.png";\n');
    put(join(cwd, "src", "assets", "theme.css"), '.hero { background: url("./logo.png?v=2") no-repeat; }\n');
    put(join(cwd, "src", "other", "Other.tsx"), 'import otherLogo from "./logo.png";\n');
    put(join(cwd, "index.html"), '<link rel="icon" href="/icons/badge.svg" />\n');
    put(join(cwd, "manifest.json"), '{"icons":[{"src":"/icons/badge.svg"}]}\n');

    const logoRes = await scanDarkroomUsage(cwd, "src/assets/logo.png", { rg: engineMode.rg });
    assert.equal(logoRes.ok, true);
    assert.equal(logoRes.unused, false);
    assert.equal(logoRes.truncated, false);
    assert.deepEqual(
      logoRes.usedBy.map(({ file, line, matchKind }) => ({ file, line, matchKind })),
      [
        { file: "src/assets/theme.css", line: 1, matchKind: "css-url" },
        { file: "src/components/Header.tsx", line: 1, matchKind: "import" },
        { file: "src/pages/Home.ts", line: 1, matchKind: "import" },
      ],
    );
    // src/other/Other.tsx points to src/other/logo.png, not src/assets/logo.png.
    assert.equal(logoRes.usedBy.some((u) => u.file === "src/other/Other.tsx"), false);

    const badgeRes = await scanDarkroomUsage(cwd, "public/icons/badge.svg", { rg: engineMode.rg });
    assert.equal(badgeRes.ok, true);
    assert.equal(badgeRes.unused, false);
    assert.deepEqual(
      badgeRes.usedBy.map(({ file, line, matchKind }) => ({ file, line, matchKind })),
      [
        { file: "index.html", line: 1, matchKind: "html-attr" },
        { file: "manifest.json", line: 1, matchKind: "json" },
      ],
    );
  });

  test(`flag-like, regex-like, and shell-like filenames are treated strictly as literals (${engineMode.label})`, async () => {
    const cwd = mkdtempSync(join(temp, `special-${engineMode.label}-`));
    const flagName = "-flag.png";
    const regexName = "hero[0]+(1).png";
    const shellName = "$(echo_nope).png";
    put(join(cwd, "art", flagName));
    put(join(cwd, "art", regexName));
    put(join(cwd, "art", shellName));
    put(join(cwd, "src", "refs.ts"), [
      `import a from "../art/${flagName}";`,
      `import b from "../art/${regexName}";`,
      `import c from "../art/${shellName}";`,
      'const fake = "../art/hero01.png";',
    ].join("\n"));

    const rFlag = await scanDarkroomUsage(cwd, `art/${flagName}`, { rg: engineMode.rg });
    assert.equal(rFlag.ok, true);
    assert.equal(rFlag.unused, false);
    assert.deepEqual(rFlag.usedBy.map((u) => u.line), [1]);

    const rRegex = await scanDarkroomUsage(cwd, `art/${regexName}`, { rg: engineMode.rg });
    assert.equal(rRegex.ok, true);
    assert.equal(rRegex.unused, false);
    assert.deepEqual(rRegex.usedBy.map((u) => u.line), [2]);

    const rShell = await scanDarkroomUsage(cwd, `art/${shellName}`, { rg: engineMode.rg });
    assert.equal(rShell.ok, true);
    assert.equal(rShell.unused, false);
    assert.deepEqual(rShell.usedBy.map((u) => u.line), [3]);
  });
}

test("unused asset reports state:none-found, unused:true when no direct or folder ref exists", async () => {
  const cwd = mkdtempSync(join(temp, "unused-"));
  put(join(cwd, "art", "orphan.png"));
  put(join(cwd, "scripts", "other.gd"), 'var p = "res://art/different.png"\n');

  const res = await scanDarkroomUsage(cwd, "art/orphan.png");
  assert.equal(res.ok, true);
  assert.equal(res.state, "none-found");
  assert.equal(res.unused, true);
  assert.equal(res.inGame, "no");
  assert.equal(res.truncated, false);
  assert.equal(res.incomplete, false);
  assert.deepEqual(res.incompleteReasons, []);
  assert.deepEqual(res.usedBy, []);
  assert.deepEqual(res.possibleUses, []);
  assert.match(res.note, /no direct use/i);
  assert.match(res.note, /runtime/i);
});

test("L1: depth-1 res:// folder concatenation ('res://art/' + name) reports maybe/unsure, not unused", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    const cwd = mkdtempSync(join(temp, `depth1-${engineMode.label}-`));
    put(join(cwd, "project.godot"), "[application]\n");
    put(join(cwd, "art", "orphan.png"));
    put(join(cwd, "scripts", "dynamic.gd"), 'var p = "res://art/" + name\n');

    const res = await scanDarkroomUsage(cwd, "art/orphan.png", { rg: engineMode.rg });
    assert.equal(res.ok, true);
    assert.equal(res.state, "maybe", engineMode.label);
    assert.equal(res.inGame, "unsure", engineMode.label);
    assert.equal(res.unused, false, engineMode.label);
    assert.equal(res.incomplete, false, engineMode.label);
    assert.deepEqual(res.possibleUses.map((u) => [u.file, u.line, u.folder]), [["scripts/dynamic.gd", 1, "res://art"]]);
  }
});

test("truncated scan returns state:incomplete, truncated:true and NEVER claims unused:true even when filtered matches are empty", async () => {
  const cwd = mkdtempSync(join(temp, "truncated-"));
  put(join(cwd, "art", "icon.png"));
  put(join(cwd, "other", "icon.png"));
  put(join(cwd, "src", "other", "a.ts"), 'import x from "../../other/icon.png";\nimport y from "../../other/icon.png";\n');

  const res = await scanDarkroomUsage(cwd, "art/icon.png", { max: 1 });
  assert.equal(res.ok, true);
  assert.equal(res.state, "incomplete");
  assert.equal(res.truncated, true);
  assert.equal(res.incomplete, true);
  assert.equal(res.unused, false);
  assert.ok(res.incompleteReasons.includes("cap"));
  assert.deepEqual(res.usedBy, []);
  assert.match(res.note, /truncated/i);
});

test("H1: verifies full lines past column 4096 and marks lines over maxLineChars incomplete", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    const cwd = mkdtempSync(join(temp, `longline-${engineMode.label}-`));
    put(join(cwd, "art", "late.png"));
    const padding = "x".repeat(4500);
    put(join(cwd, "src", "bundle.ts"), `const pad = "${padding}"; import late from "../art/late.png";\n`);

    const found = await scanDarkroomUsage(cwd, "art/late.png", { rg: engineMode.rg });
    assert.equal(found.ok, true);
    assert.equal(found.state, "used", `${engineMode.label} should find hit past col 4096`);
    assert.equal(found.unused, false);
    assert.equal(found.incomplete, false);
    assert.deepEqual(found.usedBy.map((u) => [u.file, u.line, u.matchKind]), [["src/bundle.ts", 1, "import"]]);
    assert.ok(found.usedBy[0].preview.length <= 201);

    const tooLong = await scanDarkroomUsage(cwd, "art/late.png", { rg: engineMode.rg, maxLineChars: 1024 });
    assert.equal(tooLong.ok, true);
    assert.equal(tooLong.state, "incomplete");
    assert.equal(tooLong.unused, false);
    assert.equal(tooLong.incomplete, true);
    assert.ok(tooLong.incompleteReasons.includes("line-too-long"));
  }
});

test("L1: stdout buffer overflow kills search and reports incomplete, never unused", async () => {
  const cwd = mkdtempSync(join(temp, "overflow-"));
  put(join(cwd, "art", "clean.png"));
  const fakeRg = makeFakeRg("fake-rg-overflow", 'process.stdout.write("a".repeat(20_000));');

  const res = await scanDarkroomUsage(cwd, "art/clean.png", { rg: fakeRg, maxStdoutBuf: 4096 });
  assert.equal(res.ok, true);
  assert.equal(res.state, "incomplete");
  assert.equal(res.unused, false);
  assert.equal(res.incomplete, true);
  assert.equal(res.truncated, true);
  assert.ok(res.incompleteReasons.includes("overflow"));
});

test("timeout and search errors (ENOENT, exit 2, unreadable rg match) report incomplete, never unused", async () => {
  const cwd = mkdtempSync(join(temp, "errors-"));
  put(join(cwd, "art", "clean.png"));

  const slowRg = makeFakeRg("fake-rg-slow", "setTimeout(() => {}, 10_000);");
  const timedOut = await scanDarkroomUsage(cwd, "art/clean.png", { rg: slowRg, timeoutMs: 120 });
  assert.equal(timedOut.ok, true);
  assert.equal(timedOut.state, "incomplete");
  assert.equal(timedOut.unused, false);
  assert.equal(timedOut.incomplete, true);
  assert.ok(timedOut.incompleteReasons.includes("timeout"));

  const missingRg = await scanDarkroomUsage(cwd, "art/clean.png", { rg: join(temp, "does-not-exist-rg") });
  assert.equal(missingRg.ok, true);
  assert.equal(missingRg.state, "incomplete");
  assert.equal(missingRg.unused, false);
  assert.ok(missingRg.incompleteReasons.includes("search-error"));

  const failRg = makeFakeRg("fake-rg-exit2", "process.exit(2);");
  const exited = await scanDarkroomUsage(cwd, "art/clean.png", { rg: failRg });
  assert.equal(exited.ok, true);
  assert.equal(exited.state, "incomplete");
  assert.equal(exited.unused, false);
  assert.ok(exited.incompleteReasons.includes("search-error"));

  const binaryMatchRg = makeFakeRg(
    "fake-rg-bytes",
    'console.log(JSON.stringify({ type: "match", data: { path: { text: "a.gd" }, line_number: 1, lines: { bytes: "abc" } } }));',
  );
  const unreadable = await scanDarkroomUsage(cwd, "art/clean.png", { rg: binaryMatchRg });
  assert.equal(unreadable.ok, true);
  assert.equal(unreadable.state, "incomplete");
  assert.equal(unreadable.unused, false);
  assert.ok(unreadable.incompleteReasons.includes("unreadable-match"));
});

test("M1: folder-only and runtime-built loads report state:maybe with unused:false, without matching siblings", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    const cwd = mkdtempSync(join(temp, `folder-${engineMode.label}-`));
    put(join(cwd, "docs", "art_templates", "boards", "depot", "ground.png"));
    put(join(cwd, "docs", "art_templates", "boards", "depot", "other.png"));
    put(join(cwd, "art", "fx", "spark.png"));
    put(join(cwd, "art", "fx", "smoke.png"));
    put(join(cwd, "docs", "GUIDE.md"), [
      "Templates live in `docs/art_templates/`.",
      "Per-board folder: `docs/art_templates/boards/<board>/`.",
      "Specific sibling only: docs/art_templates/boards/depot/other.png",
    ].join("\n"));
    put(join(cwd, "scripts", "fx.gd"), [
      'const FX_DIR = "res://art/fx/"',
      'var other = preload("res://art/fx/smoke.png")',
    ].join("\n"));

    const tmpl = await scanDarkroomUsage(cwd, "docs/art_templates/boards/depot/ground.png", { rg: engineMode.rg });
    assert.equal(tmpl.ok, true);
    assert.equal(tmpl.state, "maybe");
    assert.equal(tmpl.unused, false);
    assert.deepEqual(tmpl.usedBy, []);
    assert.deepEqual(
      tmpl.possibleUses.map((u) => [u.file, u.line, u.matchKind]),
      [
        ["docs/GUIDE.md", 1, "folder"],
        ["docs/GUIDE.md", 2, "folder"],
      ],
    );

    const fx = await scanDarkroomUsage(cwd, "art/fx/spark.png", { rg: engineMode.rg });
    assert.equal(fx.ok, true);
    assert.equal(fx.state, "maybe");
    assert.equal(fx.unused, false);
    assert.deepEqual(fx.usedBy, []);
    assert.deepEqual(fx.possibleUses.map((u) => [u.file, u.line, u.folder]), [["scripts/fx.gd", 1, "art/fx"]]);
  }
});

test("AtlasTexture and SpriteFrames .tres files are detected as used (with and without uid://)", async () => {
  const cwd = mkdtempSync(join(temp, "tres-"));
  put(join(cwd, "project.godot"), "[application]\n");
  put(join(cwd, "art", "atlas_sheet.png"));
  put(join(cwd, "art", "atlas_sheet.png.import"), '[remap]\nuid="uid://atlas123456"\n');
  put(join(cwd, "art", "sprite_sheet.png"));

  put(join(cwd, "resources", "icon_atlas.tres"), [
    '[gd_resource type="AtlasTexture" load_steps=2 format=3]',
    '[ext_resource type="Texture2D" uid="uid://atlas123456" path="res://art/atlas_sheet.png" id="1_a"]',
    "[resource]",
    'atlas = ExtResource("1_a")',
    "region = Rect2(0, 0, 32, 32)",
  ].join("\n"));

  put(join(cwd, "resources", "hero_frames.tres"), [
    '[gd_resource type="SpriteFrames" load_steps=3 format=3]',
    '[ext_resource type="Texture2D" path="res://art/sprite_sheet.png" id="1_s"]',
    '[sub_resource type="AtlasTexture" id="AtlasTexture_1"]',
    'atlas = ExtResource("1_s")',
    "region = Rect2(0, 0, 32, 32)",
    "[resource]",
    'animations = [{ "frames": [{ "texture": SubResource("AtlasTexture_1") }], "name": &"idle" }]',
  ].join("\n"));

  const atlasRes = await scanDarkroomUsage(cwd, "art/atlas_sheet.png");
  assert.equal(atlasRes.ok, true);
  assert.equal(atlasRes.state, "used");
  assert.equal(atlasRes.unused, false);
  assert.deepEqual(atlasRes.usedBy.map((u) => [u.file, u.line, u.matchKind]), [["resources/icon_atlas.tres", 2, "godot-uid"]]);

  const framesRes = await scanDarkroomUsage(cwd, "art/sprite_sheet.png");
  assert.equal(framesRes.ok, true);
  assert.equal(framesRes.state, "used");
  assert.equal(framesRes.unused, false);
  assert.deepEqual(framesRes.usedBy.map((u) => [u.file, u.line, u.matchKind]), [["resources/hero_frames.tres", 2, "godot-res"]]);
});

test("M2: credential files count as uses without returning their preview text", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    const cwd = mkdtempSync(join(temp, `creds-${engineMode.label}-`));
    const secretVal = "SUPER_SECRET_TOKEN_XYZ_987";
    put(join(cwd, "art", "brand", "logo.png"));
    put(join(cwd, ".env"), `API_KEY=${secretVal} APP_LOGO=art/brand/logo.png\n`);
    put(join(cwd, "credentials.json"), `{"token":"${secretVal}","logo":"art/brand/logo.png"}\n`);
    put(join(cwd, "server.key"), `${secretVal} art/brand/logo.png\n`);
    put(join(cwd, "cert.pem"), `${secretVal} art/brand/\n`);

    const res = await scanDarkroomUsage(cwd, "art/brand/logo.png", { rg: engineMode.rg });
    assert.equal(res.ok, true);
    assert.equal(res.state, "used", `${engineMode.label} should detect credential file refs`);
    assert.equal(res.unused, false);
    assert.equal(JSON.stringify(res).includes(secretVal), false, "secret text must never appear in response");

    const byFile = new Map(res.usedBy.map((u) => [u.file, u]));
    for (const f of [".env", "credentials.json", "server.key"]) {
      assert.ok(byFile.has(f), `${engineMode.label}: expected ${f} in usedBy`);
      assert.equal(byFile.get(f).preview, null);
      assert.equal(byFile.get(f).redacted, true);
    }

    const pem = res.possibleUses.find((u) => u.file === "cert.pem");
    assert.ok(pem, `${engineMode.label}: expected cert.pem in possibleUses`);
    assert.equal(pem.preview, null);
    assert.equal(pem.redacted, true);
  }
});

test("L3: target picture swapped, deleted, or replaced with symlink during scan reports incomplete, never unused", async () => {
  for (const mode of ["replace", "delete", "symlink"]) {
    const cwd = mkdtempSync(join(temp, `swap-${mode}-`));
    const target = put(join(cwd, "art", "lone.png"), pngBytes);
    const other = put(join(temp, `swap-target-${mode}.png`), Buffer.concat([pngBytes, Buffer.from("alt")]));

    const res = await scanDarkroomUsage(cwd, "art/lone.png", {
      onBeforeFinalCheck: () => {
        if (mode === "replace") {
          unlinkSync(target);
          writeFileSync(target, Buffer.concat([pngBytes, Buffer.from("new")]));
        } else if (mode === "delete") {
          unlinkSync(target);
        } else {
          unlinkSync(target);
          symlinkSync(other, target);
        }
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.state, "incomplete", `${mode} must report incomplete`);
    assert.equal(res.unused, false, `${mode} must never report unused`);
    assert.equal(res.incomplete, true);
    assert.ok(res.incompleteReasons.includes("asset-changed"));
  }
});

test("parent-folder pass filters 2,000 concrete sibling mentions while streaming, reaching none-found or maybe, and enforces byte cap", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  const siblings = Array.from({ length: 2000 }, (_, i) => `res://art/pipeline/other/item_${String(i).padStart(4, "0")}.png`).join("\n") + "\n";

  for (const engineMode of engines) {
    const cwdNone = mkdtempSync(join(temp, `busy-none-${engineMode.label}-`));
    put(join(cwdNone, "art", "pipeline", "orphan", "unused_pic.png"));
    put(join(cwdNone, "data", "manifest.txt"), siblings);

    const resNone = await scanDarkroomUsage(cwdNone, "art/pipeline/orphan/unused_pic.png", { rg: engineMode.rg, max: 500 });
    assert.equal(resNone.ok, true);
    assert.equal(resNone.state, "none-found", `${engineMode.label} should reach none-found past 2,000 siblings`);
    assert.equal(resNone.unused, true);
    assert.equal(resNone.incomplete, false);
    assert.equal(resNone.truncated, false);
    assert.deepEqual(resNone.usedBy, []);
    assert.deepEqual(resNone.possibleUses, []);

    const cwdMaybe = mkdtempSync(join(temp, `busy-maybe-${engineMode.label}-`));
    put(join(cwdMaybe, "art", "pipeline", "orphan", "unused_pic.png"));
    put(join(cwdMaybe, "data", "manifest.txt"), siblings);
    put(join(cwdMaybe, "scripts", "loader.gd"), 'const PIPE_DIR = "res://art/pipeline/"\n');

    const resMaybe = await scanDarkroomUsage(cwdMaybe, "art/pipeline/orphan/unused_pic.png", { rg: engineMode.rg, max: 500 });
    assert.equal(resMaybe.ok, true);
    assert.equal(resMaybe.state, "maybe", `${engineMode.label} should reach maybe past 2,000 siblings`);
    assert.equal(resMaybe.unused, false);
    assert.equal(resMaybe.incomplete, false);
    assert.deepEqual(resMaybe.possibleUses.map((u) => [u.file, u.line, u.folder]), [["scripts/loader.gd", 1, "art/pipeline"]]);

    const resByteCap = await scanDarkroomUsage(cwdNone, "art/pipeline/orphan/unused_pic.png", {
      rg: engineMode.rg,
      max: 500,
      maxStdoutBytes: 8192,
    });
    assert.equal(resByteCap.ok, true);
    assert.equal(resByteCap.state, "incomplete");
    assert.equal(resByteCap.unused, false);
    assert.equal(resByteCap.incomplete, true);
    assert.ok(resByteCap.incompleteReasons.includes("bytes-limit"));
  }
});

test("sha256sum binary-mode '*' prefix is treated as a delimiter without matching globs", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    const cwd = mkdtempSync(join(temp, `sha-${engineMode.label}-`));
    put(join(cwd, "tools", "visual_goldens", "60_title_1920x1080.png"));
    put(join(cwd, "tools", "visual_goldens", "SHA256SUMS"), "9163539707182f8aed9004f759a550172b34f615db949930565e5dd067f5ab76 *60_title_1920x1080.png\n");
    put(join(cwd, "tools", "visual_goldens", "glob.txt"), 'pattern = "*60_title_1920x1080.png"\n');

    const res = await scanDarkroomUsage(cwd, "tools/visual_goldens/60_title_1920x1080.png", { rg: engineMode.rg });
    assert.equal(res.ok, true);
    assert.equal(res.state, "used");
    assert.equal(res.inGame, "no");
    assert.equal(res.unused, false);
    assert.deepEqual(
      res.usedBy.map((u) => [u.file, u.line, u.matchKind, u.kind]),
      [["tools/visual_goldens/SHA256SUMS", 1, "path", "listed"]],
    );
  }
});

test("inGame classification across both search engines: catalogue, scene, read/unread data, test/tool scripts, folder loads, unknown ext, incomplete", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    // 1. Catalogue-only picture -> inGame: no, state: used, unused: false, kind: listed
    const cwdCat = mkdtempSync(join(temp, `ig-cat-${engineMode.label}-`));
    put(join(cwdCat, "art", "concept", "sheet.png"));
    put(join(cwdCat, "art", "concept", "sheet.png.uid"), "uid://abc123\n");
    put(join(cwdCat, "art", "concept", "catalogue.uid"), 'uid://other99 "art/concept/sheet.png"\n');
    put(join(cwdCat, "docs", "CATALOG.md"), "Preview: art/concept/sheet.png\n");
    put(join(cwdCat, "README.md"), "- art/concept/sheet.png\n");
    put(join(cwdCat, "tools", "prep.py"), 'SRC = "art/concept/sheet.png"\n');
    put(join(cwdCat, "tools", "check.gd"), 'const P = "art/concept/sheet.png"\n');
    put(join(cwdCat, "tests", "test_ui.gd"), 'const P = "art/concept/sheet.png"\n');
    put(join(cwdCat, "scripts", "player_test.gd"), 'const P = "art/concept/sheet.png"\n');
    put(join(cwdCat, "src", "widget.test.ts"), 'import s from "../art/concept/sheet.png";\n');
    put(join(cwdCat, "SHA256SUMS"), "0".repeat(64) + " *art/concept/sheet.png\n");
    const rCat = await scanDarkroomUsage(cwdCat, "art/concept/sheet.png", { rg: engineMode.rg });
    assert.equal(rCat.ok, true);
    assert.equal(rCat.state, "used", engineMode.label);
    assert.equal(rCat.unused, false, engineMode.label);
    assert.equal(rCat.inGame, "no", engineMode.label);
    assert.ok(rCat.usedBy.length >= 8, engineMode.label);
    assert.ok(rCat.usedBy.every((u) => u.kind === "listed"), `${engineMode.label}: ${JSON.stringify(rCat.usedBy)}`);

    // 2. Scene use -> inGame: yes, kind: game (alongside listed docs)
    const cwdScene = mkdtempSync(join(temp, `ig-scene-${engineMode.label}-`));
    put(join(cwdScene, "project.godot"), "[application]\n");
    put(join(cwdScene, "art", "hero.png"));
    put(join(cwdScene, "docs", "ART.md"), "Hero: res://art/hero.png\n");
    put(join(cwdScene, "scenes", "main.tscn"), '[ext_resource type="Texture2D" path="res://art/hero.png" id="1"]\n');
    const rScene = await scanDarkroomUsage(cwdScene, "art/hero.png", { rg: engineMode.rg });
    assert.equal(rScene.ok, true);
    assert.equal(rScene.state, "used", engineMode.label);
    assert.equal(rScene.inGame, "yes", engineMode.label);
    assert.deepEqual(
      rScene.usedBy.map((u) => [u.file, u.kind]),
      [
        ["docs/ART.md", "listed"],
        ["scenes/main.tscn", "game"],
      ],
    );

    // 3. Data file read by game script -> inGame: yes, data entry kind: game
    const cwdDataRead = mkdtempSync(join(temp, `ig-dataread-${engineMode.label}-`));
    put(join(cwdDataRead, "project.godot"), "[application]\n");
    put(join(cwdDataRead, "art", "item.png"));
    put(join(cwdDataRead, "data", "items.json"), '{"icon":"res://art/item.png"}\n');
    put(join(cwdDataRead, "scripts", "loader.gd"), 'const PATH = "res://data/items.json"\n');
    const rDataRead = await scanDarkroomUsage(cwdDataRead, "art/item.png", { rg: engineMode.rg });
    assert.equal(rDataRead.ok, true);
    assert.equal(rDataRead.state, "used", engineMode.label);
    assert.equal(rDataRead.inGame, "yes", engineMode.label);
    assert.deepEqual(rDataRead.usedBy.map((u) => [u.file, u.kind]), [["data/items.json", "game"]]);

    // 4. Data file nobody reads (or only test/tool reads, or similar filename) -> inGame: no, kind: listed
    const cwdDataUnread = mkdtempSync(join(temp, `ig-dataunread-${engineMode.label}-`));
    put(join(cwdDataUnread, "project.godot"), "[application]\n");
    put(join(cwdDataUnread, "art", "item.png"));
    put(join(cwdDataUnread, "data", "items.json"), '{"icon":"res://art/item.png"}\n');
    put(join(cwdDataUnread, "config", "export.cfg"), 'icon="res://art/item.png"\n');
    put(join(cwdDataUnread, "meta", "table.csv"), "icon,res://art/item.png\n");
    put(join(cwdDataUnread, "meta", "list.yaml"), "icon: res://art/item.png\n");
    put(join(cwdDataUnread, "tools", "check.gd"), 'var p = "res://data/items.json"\n');
    put(join(cwdDataUnread, "scripts", "other.gd"), 'var p = "res://data/extra_items.json"\n');
    const rDataUnread = await scanDarkroomUsage(cwdDataUnread, "art/item.png", { rg: engineMode.rg });
    assert.equal(rDataUnread.ok, true);
    assert.equal(rDataUnread.state, "used", engineMode.label);
    assert.equal(rDataUnread.unused, false, engineMode.label);
    assert.equal(rDataUnread.inGame, "no", engineMode.label);
    assert.ok(rDataUnread.usedBy.every((u) => u.kind === "listed"), `${engineMode.label}: ${JSON.stringify(rDataUnread.usedBy)}`);

    // 5. Script that builds the path or loads the folder -> not "no" (unsure)
    const cwdFolder = mkdtempSync(join(temp, `ig-folder-${engineMode.label}-`));
    put(join(cwdFolder, "project.godot"), "[application]\n");
    put(join(cwdFolder, "art", "fx", "spark.png"));
    put(join(cwdFolder, "scripts", "fx.gd"), 'var dir = "res://art/fx/" + id + ".png"\n');
    const rFolder = await scanDarkroomUsage(cwdFolder, "art/fx/spark.png", { rg: engineMode.rg });
    assert.equal(rFolder.ok, true);
    assert.equal(rFolder.state, "maybe", engineMode.label);
    assert.equal(rFolder.unused, false, engineMode.label);
    assert.equal(rFolder.inGame, "unsure", engineMode.label);

    // 5b. Folder mentioned only in docs/tools -> inGame: no, state: maybe, unused: false
    const cwdFolderDoc = mkdtempSync(join(temp, `ig-folderdoc-${engineMode.label}-`));
    put(join(cwdFolderDoc, "art", "drafts", "sketch.png"));
    put(join(cwdFolderDoc, "docs", "NOTES.md"), "Drafts live in art/drafts/\n");
    put(join(cwdFolderDoc, "tools", "pack.py"), 'DIR = "art/drafts/"\n');
    const rFolderDoc = await scanDarkroomUsage(cwdFolderDoc, "art/drafts/sketch.png", { rg: engineMode.rg });
    assert.equal(rFolderDoc.ok, true);
    assert.equal(rFolderDoc.state, "maybe", engineMode.label);
    assert.equal(rFolderDoc.unused, false, engineMode.label);
    assert.equal(rFolderDoc.inGame, "no", engineMode.label);

    // 6. Unknown extension -> cautious kind: game, inGame: yes
    const cwdUnknown = mkdtempSync(join(temp, `ig-unk-${engineMode.label}-`));
    put(join(cwdUnknown, "art", "prop.png"));
    put(join(cwdUnknown, "assets", "prop.customfmt"), 'tex = "art/prop.png"\n');
    const rUnknown = await scanDarkroomUsage(cwdUnknown, "art/prop.png", { rg: engineMode.rg });
    assert.equal(rUnknown.ok, true);
    assert.equal(rUnknown.inGame, "yes", engineMode.label);
    assert.deepEqual(rUnknown.usedBy.map((u) => [u.file, u.kind]), [["assets/prop.customfmt", "game"]]);

    // 7. Incomplete scan -> NEVER "no"
    const cwdInc = mkdtempSync(join(temp, `ig-inc-${engineMode.label}-`));
    put(join(cwdInc, "art", "icon.png"));
    put(join(cwdInc, "other", "icon.png"));
    put(join(cwdInc, "src", "other", "a.ts"), 'import x from "../../other/icon.png";\nimport y from "../../other/icon.png";\n');
    const rInc = await scanDarkroomUsage(cwdInc, "art/icon.png", { rg: engineMode.rg, max: 1 });
    assert.equal(rInc.ok, true);
    assert.equal(rInc.state, "incomplete", engineMode.label);
    assert.equal(rInc.unused, false, engineMode.label);
    assert.notEqual(rInc.inGame, "no", engineMode.label);
    assert.equal(rInc.inGame, "unsure", engineMode.label);
  }
});

test("data-file lookup cut short treats entry as kind:game and inGame:unsure (never no)", async () => {
  const cwd = mkdtempSync(join(temp, "ig-data-cutshort-"));
  put(join(cwd, "art", "icon.png"));
  put(join(cwd, "data", "items.json"), '{"icon":"art/icon.png"}\n');

  // Fake rg that succeeds for the asset scan (matching data/items.json) and exits 2 for the data-file lookup.
  const fakeRg = makeFakeRg(
    "fake-rg-data-fail",
    [
      'const idx = process.argv.indexOf("-e");',
      'const lit = idx >= 0 ? process.argv[idx + 1] : "";',
      'if (lit === "items.json") process.exit(2);',
      'if (lit === "icon.png") {',
      '  console.log(JSON.stringify({ type: "match", data: { path: { text: "data/items.json" }, line_number: 1, lines: { text: "{\\"icon\\":\\"art/icon.png\\"}\\n" }, submatches: [{ start: 9 }] } }));',
      '  process.exit(0);',
      '}',
      'process.exit(1);',
    ].join("\n"),
  );

  const res = await scanDarkroomUsage(cwd, "art/icon.png", { rg: fakeRg });
  assert.equal(res.ok, true);
  assert.equal(res.state, "used");
  assert.equal(res.unused, false);
  assert.equal(res.incomplete, true);
  assert.equal(res.inGame, "unsure");
  assert.deepEqual(res.usedBy.map((u) => [u.file, u.kind]), [["data/items.json", "game"]]);
  assert.ok(res.incompleteReasons.includes("search-error"));
});

test("refuses path traversal, outside-project paths, .git, symlink escapes, and invalid params", async (t) => {
  const { dir, get, getRaw } = await httpFixture(t);
  const outside = mkdtempSync(join(temp, "outside-"));
  const secretImg = put(join(outside, "secret.png"));
  const secretImport = put(join(outside, "secret.png.import"), '[remap]\nuid="uid://leaked123"\n');

  put(join(dir, "art", "ok.png"));
  put(join(dir, ".git", "hidden.png"));
  mkdirSync(join(dir, "art", "folder.png"), { recursive: true });
  symlinkSync(secretImg, join(dir, "art", "escape.png"));
  symlinkSync(outside, join(dir, "linked-dir"), "dir");
  symlinkSync(secretImport, join(dir, "art", "ok.png.import"));

  for (const badPath of [
    "../outside/secret.png",
    "art/../../secret.png",
    "/etc/passwd",
    "C:/secret.png",
    "art\\ok.png",
    "art/ok\0.png",
    ".git/hidden.png",
    ".git/config",
    "art/escape.png",
    "linked-dir/secret.png",
  ]) {
    const r = await get({ path: badPath });
    assert.equal(r.status, 403, `expected 403 for ${JSON.stringify(badPath)}`);
  }

  assert.equal((await get({ path: "" })).status, 400);
  assert.equal((await get({ path: "art/folder.png" })).status, 400);
  assert.equal((await get({ path: "art/missing.png" })).status, 404);
  assert.equal((await get({ cwd: outside, path: "secret.png" })).status, 403);
  assert.equal((await get({ project: "../evil", path: "art/ok.png" })).status, 400);
  assert.equal((await get({ project: "foo..bar", path: "art/ok.png" })).status, 400);
  assert.equal((await get({ project: ".hidden", path: "art/ok.png" })).status, 400);
  assert.equal((await get({ project: "", path: "art/ok.png" })).status, 400);
  assert.equal((await getRaw({ path: "art/ok.png" })).status, 400);

  // Symlinked .import sidecar pointing outside must be ignored (uid stays null) and mark incomplete.
  const okRes = await get({ path: "art/ok.png" });
  assert.equal(okRes.status, 200);
  const body = await okRes.json();
  assert.equal(body.uid, null);
  assert.equal(body.incomplete, true);
  assert.equal(body.unused, false);
});

function gitRun(cwd, args) {
  execFileSync("git", args, {
    cwd,
    env: { ...safeGitEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t.invalid" },
    stdio: "pipe",
  });
}

test("file-search.mjs gitGrepArgs defaults stay unchanged for existing callers", () => {
  assert.deepEqual(
    gitGrepArgs({ q: "needle", regex: false, caseSensitive: false }),
    ["-c", "core.quotepath=off", "grep", "-n", "-I", "--column", "-z", "--no-color", "--untracked", "-i", "-F", "-e", "needle", "--"],
  );
  assert.deepEqual(
    gitGrepArgs({ q: "needle", regex: true, caseSensitive: true }, { noIndex: true }),
    ["-c", "core.quotepath=off", "grep", "-n", "-I", "--column", "-z", "--no-color", "--no-index", "--exclude-standard", "-E", "-e", "needle", "--"],
  );
});

test("H1: searches ignored files in both engines while skipping only .git/.godot/.import/node_modules without marking incomplete", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    // 1. Ignored directory contains a real reference -> must be found!
    const cwdIgnored = mkdtempSync(join(temp, `h1-ign-${engineMode.label}-`));
    gitRun(cwdIgnored, ["init", "-q"]);
    put(join(cwdIgnored, ".gitignore"), "build/\nlocal_ignored/\n");
    put(join(cwdIgnored, "art", "hero.png"));
    put(join(cwdIgnored, "local_ignored", "scene.tscn"), '[ext_resource type="Texture2D" path="res://art/hero.png" id="1"]\n');
    gitRun(cwdIgnored, ["add", ".gitignore", "art/hero.png"]);
    gitRun(cwdIgnored, ["commit", "-q", "-m", "init"]);

    const rIgn = await scanDarkroomUsage(cwdIgnored, "art/hero.png", { rg: engineMode.rg });
    assert.equal(rIgn.ok, true);
    assert.equal(rIgn.state, "used", engineMode.label);
    assert.equal(rIgn.unused, false, engineMode.label);
    assert.equal(rIgn.inGame, "yes", engineMode.label);
    assert.ok(rIgn.usedBy.some((u) => u.file === "local_ignored/scene.tscn"), `${engineMode.label}: ${JSON.stringify(rIgn.usedBy)}`);

    // 2. Regenerated folders (.git, .godot, .import, node_modules) are skipped WITHOUT marking incomplete.
    const cwdRegen = mkdtempSync(join(temp, `h1-regen-${engineMode.label}-`));
    gitRun(cwdRegen, ["init", "-q"]);
    put(join(cwdRegen, "art", "unused.png"));
    put(join(cwdRegen, ".godot", "cache.txt"), "res://art/unused.png\n");
    put(join(cwdRegen, ".import", "cache.txt"), "res://art/unused.png\n");
    put(join(cwdRegen, "node_modules", "pkg", "index.js"), '"art/unused.png"\n');
    put(join(cwdRegen, "nested", ".godot", "x.txt"), "res://art/unused.png\n");
    put(join(cwdRegen, "nested", "node_modules", "x.js"), '"art/unused.png"\n');
    gitRun(cwdRegen, ["add", "art/unused.png"]);
    gitRun(cwdRegen, ["commit", "-q", "-m", "init"]);

    const rRegen = await scanDarkroomUsage(cwdRegen, "art/unused.png", { rg: engineMode.rg });
    assert.equal(rRegen.ok, true);
    assert.equal(rRegen.state, "none-found", `${engineMode.label}: ${JSON.stringify(rRegen)}`);
    assert.equal(rRegen.unused, true, engineMode.label);
    assert.equal(rRegen.incomplete, false, engineMode.label);
    assert.equal(rRegen.inGame, "no", engineMode.label);
  }
});

test("H2: searches binary/non-UTF-8 .scn/.res as text without returning binary previews; RSCC marks incomplete/unsure", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    // 1. Uncompressed binary RSRC .scn and non-UTF-8 .res containing literal path
    const cwdBin = mkdtempSync(join(temp, `h2-bin-${engineMode.label}-`));
    put(join(cwdBin, "project.godot"), "[application]\n");
    put(join(cwdBin, "art", "sprite.png"));
    put(
      join(cwdBin, "scenes", "level.scn"),
      Buffer.concat([Buffer.from("RSRC\x00\x00\x00\x01\xff\xfe"), Buffer.from("res://art/sprite.png"), Buffer.from("\x00\x02SECRET_BIN_MARKER\n")]),
    );
    put(
      join(cwdBin, "resources", "data.res"),
      Buffer.concat([Buffer.from([0x80, 0x81, 0x00]), Buffer.from("res://art/sprite.png"), Buffer.from([0x00, 0xff, 0x0a])]),
    );

    const rBin = await scanDarkroomUsage(cwdBin, "art/sprite.png", { rg: engineMode.rg });
    assert.equal(rBin.ok, true);
    assert.equal(rBin.state, "used", `${engineMode.label}: ${JSON.stringify(rBin)}`);
    assert.equal(rBin.unused, false, engineMode.label);
    assert.equal(rBin.inGame, "yes", engineMode.label);
    assert.equal(rBin.incomplete, false, engineMode.label);
    const scn = rBin.usedBy.find((u) => u.file === "scenes/level.scn");
    const res = rBin.usedBy.find((u) => u.file === "resources/data.res");
    assert.ok(scn, `${engineMode.label}: expected scenes/level.scn`);
    assert.ok(res, `${engineMode.label}: expected resources/data.res`);
    assert.equal(scn.preview, null, "binary preview must be suppressed");
    assert.equal(scn.binary, true);
    assert.equal(res.preview, null, "binary preview must be suppressed");
    assert.equal(res.binary, true);
    assert.equal(JSON.stringify(rBin).includes("SECRET_BIN_MARKER"), false);

    // 2. Compressed RSCC .scn marks scan incomplete/unsure, never unused:true
    const cwdComp = mkdtempSync(join(temp, `h2-rscc-${engineMode.label}-`));
    put(join(cwdComp, "project.godot"), "[application]\n");
    put(join(cwdComp, "art", "maybe_used.png"));
    put(join(cwdComp, "scenes", "packed.scn"), Buffer.concat([Buffer.from("RSCC"), Buffer.from([0x00, 0x01, 0x02, 0x78, 0x9c])]));

    const rComp = await scanDarkroomUsage(cwdComp, "art/maybe_used.png", { rg: engineMode.rg });
    assert.equal(rComp.ok, true);
    assert.equal(rComp.state, "incomplete", engineMode.label);
    assert.equal(rComp.unused, false, engineMode.label);
    assert.equal(rComp.inGame, "unsure", engineMode.label);
    assert.equal(rComp.incomplete, true, engineMode.label);
    assert.ok(rComp.incompleteReasons.includes("compressed-resource"), `${engineMode.label}: ${JSON.stringify(rComp.incompleteReasons)}`);
  }
});

test("M1: safeGitEnv strips all GIT_* vars from base env and sets safe -c args; spoofed GIT_DIR cannot hijack scan", async () => {
  const polluted = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GIT_DIR: "/nonexistent/evil.git",
    GIT_WORK_TREE: "/nonexistent/evil-tree",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.fsmonitor",
    GIT_CONFIG_VALUE_0: "touch /tmp/pwned",
    GIT_EXEC_PATH: "/nonexistent",
    CUSTOM_SECRET: "should-not-leak",
  };
  const clean = safeGitEnv(polluted);
  assert.equal(clean.PATH, process.env.PATH);
  assert.equal(clean.GIT_DIR, undefined);
  assert.equal(clean.GIT_WORK_TREE, undefined);
  assert.equal(clean.GIT_CONFIG_COUNT, undefined);
  assert.equal(clean.GIT_CONFIG_KEY_0, undefined);
  assert.equal(clean.GIT_CONFIG_VALUE_0, undefined);
  assert.equal(clean.GIT_EXEC_PATH, undefined);
  assert.equal(clean.CUSTOM_SECRET, undefined);
  assert.equal(clean.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(clean.GIT_TERMINAL_PROMPT, "0");
  assert.equal(clean.GIT_OPTIONAL_LOCKS, "0");
  assert.ok(SAFE_GIT_CONFIG_ARGS.includes("core.fsmonitor=false"));
  assert.ok(SAFE_GIT_CONFIG_ARGS.some((a) => a.startsWith("core.hooksPath=")));

  const cwd = mkdtempSync(join(temp, "m1-spoof-"));
  const evil = mkdtempSync(join(temp, "m1-evil-"));
  gitRun(cwd, ["init", "-q"]);
  put(join(cwd, "art", "hero.png"));
  put(join(cwd, "scripts", "a.gd"), 'preload("res://art/hero.png")\n');
  put(join(evil, "spoof.gd"), 'preload("res://art/hero.png")\n');
  gitRun(cwd, ["add", "."]);
  gitRun(cwd, ["commit", "-q", "-m", "init"]);

  const savedDir = process.env.GIT_DIR;
  const savedTree = process.env.GIT_WORK_TREE;
  process.env.GIT_DIR = join(evil, ".git");
  process.env.GIT_WORK_TREE = evil;
  try {
    const res = await scanDarkroomUsage(cwd, "art/hero.png", { rg: null });
    assert.equal(res.ok, true);
    assert.equal(res.state, "used");
    assert.equal(res.incomplete, false);
    assert.deepEqual(res.usedBy.map((u) => u.file), ["scripts/a.gd"]);
  } finally {
    if (savedDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = savedDir;
    if (savedTree === undefined) delete process.env.GIT_WORK_TREE;
    else process.env.GIT_WORK_TREE = savedTree;
  }
});

test("M2: reads confined <picture>.uid sidecar and marks unreadable/invalid/symlinked .uid incomplete/unsure", async () => {
  assert.equal(parseGodotUidSidecar("uid://abc12345\n"), "uid://abc12345");
  assert.equal(parseGodotUidSidecar("not a uid\n"), null);

  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    // Valid .uid sidecar finds uid-only reference
    const cwdOk = mkdtempSync(join(temp, `m2-ok-${engineMode.label}-`));
    put(join(cwdOk, "project.godot"), "[application]\n");
    put(join(cwdOk, "art", "item.png"));
    put(join(cwdOk, "art", "item.png.uid"), "uid://sidecar789xyz\n");
    put(join(cwdOk, "scenes", "bag.tscn"), '[ext_resource type="Texture2D" uid="uid://sidecar789xyz" id="1"]\n');

    const rOk = await scanDarkroomUsage(cwdOk, "art/item.png", { rg: engineMode.rg });
    assert.equal(rOk.ok, true);
    assert.equal(rOk.uid, "uid://sidecar789xyz", engineMode.label);
    assert.equal(rOk.state, "used", engineMode.label);
    assert.equal(rOk.inGame, "yes", engineMode.label);
    assert.equal(rOk.incomplete, false, engineMode.label);
    assert.deepEqual(rOk.usedBy.map((u) => [u.file, u.matchKind]), [["scenes/bag.tscn", "godot-uid"]]);

    // Unparseable .uid sidecar -> incomplete / unsure (never unused)
    const cwdBad = mkdtempSync(join(temp, `m2-bad-${engineMode.label}-`));
    put(join(cwdBad, "project.godot"), "[application]\n");
    put(join(cwdBad, "art", "item.png"));
    put(join(cwdBad, "art", "item.png.uid"), "corrupted-uid-data\n");

    const rBad = await scanDarkroomUsage(cwdBad, "art/item.png", { rg: engineMode.rg });
    assert.equal(rBad.ok, true);
    assert.equal(rBad.state, "incomplete", engineMode.label);
    assert.equal(rBad.unused, false, engineMode.label);
    assert.equal(rBad.inGame, "unsure", engineMode.label);
    assert.ok(rBad.incompleteReasons.includes("uid-unresolved"), engineMode.label);

    // Symlinked .uid sidecar -> incomplete / unsure
    const cwdSym = mkdtempSync(join(temp, `m2-sym-${engineMode.label}-`));
    const outsideUid = put(join(temp, `outside-${engineMode.label}.uid`), "uid://secret999\n");
    put(join(cwdSym, "project.godot"), "[application]\n");
    put(join(cwdSym, "art", "item.png"));
    symlinkSync(outsideUid, join(cwdSym, "art", "item.png.uid"));

    const rSym = await scanDarkroomUsage(cwdSym, "art/item.png", { rg: engineMode.rg });
    assert.equal(rSym.ok, true);
    assert.equal(rSym.uid, null, engineMode.label);
    assert.equal(rSym.state, "incomplete", engineMode.label);
    assert.equal(rSym.unused, false, engineMode.label);
    assert.equal(rSym.inGame, "unsure", engineMode.label);
    assert.ok(rSym.incompleteReasons.includes("uid-unresolved"), engineMode.label);
  }
});

test("M3: initialized submodule is searched; uninitialized submodule marks scan incomplete/unsure", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    // Uninitialized submodule (.gitmodules points to empty dir)
    const cwdUninit = mkdtempSync(join(temp, `m3-uninit-${engineMode.label}-`));
    gitRun(cwdUninit, ["init", "-q"]);
    put(join(cwdUninit, "art", "orphan.png"));
    put(join(cwdUninit, ".gitmodules"), '[submodule "deps/ext"]\n\tpath = deps/ext\n\turl = https://example.invalid/ext.git\n');
    mkdirSync(join(cwdUninit, "deps", "ext"), { recursive: true });
    gitRun(cwdUninit, ["add", ".gitmodules", "art/orphan.png"]);
    gitRun(cwdUninit, ["commit", "-q", "-m", "init"]);

    const rUninit = await scanDarkroomUsage(cwdUninit, "art/orphan.png", { rg: engineMode.rg });
    assert.equal(rUninit.ok, true);
    assert.equal(rUninit.state, "incomplete", engineMode.label);
    assert.equal(rUninit.unused, false, engineMode.label);
    assert.equal(rUninit.inGame, "unsure", engineMode.label);
    assert.ok(rUninit.incompleteReasons.includes("submodule"), engineMode.label);

    // Initialized submodule directory with real files is searched
    const cwdInit = mkdtempSync(join(temp, `m3-init-${engineMode.label}-`));
    gitRun(cwdInit, ["init", "-q"]);
    put(join(cwdInit, "art", "shared.png"));
    put(join(cwdInit, ".gitmodules"), '[submodule "deps/ext"]\n\tpath = deps/ext\n\turl = https://example.invalid/ext.git\n');
    put(join(cwdInit, "deps", "ext", "use.gd"), 'preload("res://art/shared.png")\n');
    gitRun(cwdInit, ["add", ".gitmodules", "art/shared.png"]);
    gitRun(cwdInit, ["commit", "-q", "-m", "init"]);

    const rInit = await scanDarkroomUsage(cwdInit, "art/shared.png", { rg: engineMode.rg });
    assert.equal(rInit.ok, true);
    assert.equal(rInit.state, "used", engineMode.label);
    assert.equal(rInit.unused, false, engineMode.label);
    assert.equal(rInit.inGame, "yes", engineMode.label);
    assert.equal(rInit.incomplete, false, engineMode.label);
    assert.deepEqual(rInit.usedBy.map((u) => u.file), ["deps/ext/use.gd"]);
  }
});

test("M4: dropping a match because isSafeMatchFile fails marks the scan incomplete/unsure", async () => {
  const cwd = mkdtempSync(join(temp, "m4-unsafe-"));
  put(join(cwd, "art", "hero.png"));
  const outside = mkdtempSync(join(temp, "m4-outside-"));
  const outsideFile = put(join(outside, "ref.gd"), 'preload("res://art/hero.png")\n');
  symlinkSync(outsideFile, join(cwd, "ref.gd"));

  const fakeRg = makeFakeRg(
    "fake-rg-unsafe-hit",
    'console.log(JSON.stringify({ type: "match", data: { path: { text: "ref.gd" }, line_number: 1, lines: { text: "preload(\\"res://art/hero.png\\")\\n" }, submatches: [{ start: 9 }] } }));\nprocess.exit(0);\n',
  );
  const res = await scanDarkroomUsage(cwd, "art/hero.png", { rg: fakeRg });
  assert.equal(res.ok, true);
  assert.equal(res.state, "incomplete");
  assert.equal(res.unused, false);
  assert.equal(res.inGame, "unsure");
  assert.deepEqual(res.usedBy, []);
  assert.ok(res.incompleteReasons.includes("unsafe-match-file"));
});

test("L2: in-flight concurrency cap (2 running, short queue, then 429) releases slots on error, timeout, and abort", async (t) => {
  const { dir, get } = await httpFixture(t);
  put(join(dir, "art", "slow.png"));

  const slowRg = makeFakeRg("fake-rg-cap-slow", "setTimeout(() => process.exit(1), 250);");
  const total = MAX_ACTIVE_SCANS + MAX_QUEUED_SCANS + 2;
  const results = await Promise.all(
    Array.from({ length: total }, () => scanDarkroomUsage(dir, "art/slow.png", { rg: slowRg })),
  );
  const statuses429 = results.filter((r) => r.status === 429);
  const completed = results.filter((r) => r.ok === true);
  assert.equal(statuses429.length, 2, "excess requests past 2 active + queue must return 429");
  assert.equal(completed.length, MAX_ACTIVE_SCANS + MAX_QUEUED_SCANS);
  assert.deepEqual(_getScanQueueState(), { active: 0, queued: 0 });

  // Verify release on error, timeout, and abort (including queued abort).
  const errRg = makeFakeRg("fake-rg-cap-err", "process.exit(2);");
  await scanDarkroomUsage(dir, "art/slow.png", { rg: errRg });
  assert.deepEqual(_getScanQueueState(), { active: 0, queued: 0 });

  const hangRg = makeFakeRg("fake-rg-cap-hang", "setTimeout(() => {}, 10_000);");
  const timed = await scanDarkroomUsage(dir, "art/slow.png", { rg: hangRg, timeoutMs: 80 });
  assert.equal(timed.incomplete, true);
  assert.ok(timed.incompleteReasons.includes("timeout"));
  assert.deepEqual(_getScanQueueState(), { active: 0, queued: 0 });

  const acRun = new AbortController();
  const runningPromise = scanDarkroomUsage(dir, "art/slow.png", { rg: hangRg, signal: acRun.signal });
  setTimeout(() => acRun.abort(), 50);
  const abortedRun = await runningPromise;
  assert.equal(abortedRun.incomplete, true);
  assert.ok(abortedRun.incompleteReasons.includes("aborted"));
  assert.deepEqual(_getScanQueueState(), { active: 0, queued: 0 });

  // HTTP handler still responds cleanly after errors/timeouts/aborts.
  const okResp = await get({ path: "art/slow.png" });
  assert.equal(okResp.status, 200);
  assert.deepEqual(_getScanQueueState(), { active: 0, queued: 0 });
});

test("Round 3 H1: quoted depth-1 folder path starts without res:// report maybe/unsure without matching prose words", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    const cases = [
      { asset: "art/orphan.png", code: 'var p = "art/" + name\n', file: "scripts/dyn.gd" },
      { asset: "assets/banner.png", code: "const p = 'assets/' + file;\n", file: "src/load.ts" },
      { asset: "assets/banner.png", code: "const p = `assets/${file}`;\n", file: "src/load.ts" },
      { asset: "assets/banner.png", code: 'const p = "/assets/" + file;\n', file: "src/load.ts" },
      { asset: "art/orphan.png", code: 'const p = "./art/" + file;\n', file: "src/load.ts" },
      { asset: "art/orphan.png", code: 'const p = "../art/" + file;\n', file: "src/load.ts" },
      { asset: "assets/banner.png", code: 'const p = "@/assets/" + file;\n', file: "src/load.ts" },
    ];
    for (const c of cases) {
      const cwd = mkdtempSync(join(temp, `r3-h1-hit-${engineMode.label}-`));
      put(join(cwd, c.asset));
      put(join(cwd, c.file), c.code);
      const res = await scanDarkroomUsage(cwd, c.asset, { rg: engineMode.rg });
      assert.equal(res.ok, true);
      assert.equal(res.state, "maybe", `${engineMode.label} ${c.code.trim()}`);
      assert.equal(res.inGame, "unsure", `${engineMode.label} ${c.code.trim()}`);
      assert.equal(res.unused, false, `${engineMode.label} ${c.code.trim()}`);
      assert.equal(res.incomplete, false, `${engineMode.label} ${c.code.trim()}`);
      assert.ok(res.possibleUses.length >= 1, `${engineMode.label} ${c.code.trim()}`);
    }

    // Ordinary prose, bare words, nested/different folders, and sibling files must NOT trigger maybe.
    const cwdNeg = mkdtempSync(join(temp, `r3-h1-neg-${engineMode.label}-`));
    put(join(cwdNeg, "art", "orphan.png"));
    put(join(cwdNeg, "scripts", "prose.gd"), [
      'var label = "art"',
      'var note = "check art/ for details"',
      'var other = "other/art/" + name',
      'var start = "start/" + name',
      'var sibling = "art/different.png"',
      'var sub = "art/sub/" + name',
    ].join("\n") + "\n");
    const rNeg = await scanDarkroomUsage(cwdNeg, "art/orphan.png", { rg: engineMode.rg });
    assert.equal(rNeg.ok, true);
    assert.equal(rNeg.state, "none-found", `${engineMode.label}: ${JSON.stringify(rNeg.possibleUses)}`);
    assert.equal(rNeg.unused, true, engineMode.label);
    assert.equal(rNeg.inGame, "no", engineMode.label);
    assert.deepEqual(rNeg.possibleUses, []);
  }
});

test("Round 3 H2: symlinked file or broken symlink marks incomplete with symlink-file (distinct from symlink-dir)", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    // Symlink to a regular file
    const cwdFile = mkdtempSync(join(temp, `r3-h2-file-${engineMode.label}-`));
    const outside = mkdtempSync(join(temp, `r3-h2-out-${engineMode.label}-`));
    const targetScene = put(join(outside, "level.tscn"), '[ext_resource type="Texture2D" path="res://art/hero.png" id="1"]\n');
    put(join(cwdFile, "art", "hero.png"));
    mkdirSync(join(cwdFile, "scenes"), { recursive: true });
    symlinkSync(targetScene, join(cwdFile, "scenes", "linked.tscn"));

    const rFile = await scanDarkroomUsage(cwdFile, "art/hero.png", { rg: engineMode.rg });
    assert.equal(rFile.ok, true);
    assert.equal(rFile.state, "incomplete", engineMode.label);
    assert.equal(rFile.unused, false, engineMode.label);
    assert.equal(rFile.inGame, "unsure", engineMode.label);
    assert.ok(rFile.incompleteReasons.includes("symlink-file"), `${engineMode.label}: ${JSON.stringify(rFile.incompleteReasons)}`);
    assert.equal(rFile.incompleteReasons.includes("symlink-dir"), false);

    // Broken symlink
    const cwdBroken = mkdtempSync(join(temp, `r3-h2-brk-${engineMode.label}-`));
    put(join(cwdBroken, "art", "hero.png"));
    symlinkSync(join(outside, "does-not-exist.tscn"), join(cwdBroken, "broken.tscn"));

    const rBroken = await scanDarkroomUsage(cwdBroken, "art/hero.png", { rg: engineMode.rg });
    assert.equal(rBroken.ok, true);
    assert.equal(rBroken.state, "incomplete", engineMode.label);
    assert.equal(rBroken.unused, false, engineMode.label);
    assert.ok(rBroken.incompleteReasons.includes("symlink-file"), `${engineMode.label}: ${JSON.stringify(rBroken.incompleteReasons)}`);

    // Symlinked directory keeps distinct symlink-dir reason
    const cwdDir = mkdtempSync(join(temp, `r3-h2-dir-${engineMode.label}-`));
    put(join(cwdDir, "art", "hero.png"));
    symlinkSync(outside, join(cwdDir, "linked-dir"), "dir");

    const rDir = await scanDarkroomUsage(cwdDir, "art/hero.png", { rg: engineMode.rg });
    assert.equal(rDir.ok, true);
    assert.equal(rDir.state, "incomplete", engineMode.label);
    assert.equal(rDir.unused, false, engineMode.label);
    assert.ok(rDir.incompleteReasons.includes("symlink-dir"), `${engineMode.label}: ${JSON.stringify(rDir.incompleteReasons)}`);
    assert.equal(rDir.incompleteReasons.includes("symlink-file"), false);
  }
});

test("Round 3 M1: readable .import with unparseable uid= marks uid-unresolved; Godot 3 .import without uid= stays complete", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    // Malformed uid= line in .import -> uid-unresolved, never unused
    const cwdBad = mkdtempSync(join(temp, `r3-m1-bad-${engineMode.label}-`));
    put(join(cwdBad, "project.godot"), "[application]\n");
    put(join(cwdBad, "art", "item.png"));
    put(join(cwdBad, "art", "item.png.import"), [
      "[remap]",
      'importer="texture"',
      'uid="not-a-valid-uid"',
      "",
      "[deps]",
      'source_file="res://art/item.png"',
    ].join("\n"));

    const rBad = await scanDarkroomUsage(cwdBad, "art/item.png", { rg: engineMode.rg });
    assert.equal(rBad.ok, true);
    assert.equal(rBad.state, "incomplete", engineMode.label);
    assert.equal(rBad.unused, false, engineMode.label);
    assert.equal(rBad.inGame, "unsure", engineMode.label);
    assert.ok(rBad.incompleteReasons.includes("uid-unresolved"), `${engineMode.label}: ${JSON.stringify(rBad.incompleteReasons)}`);

    // Godot 3 .import with legitimately no uid= line -> complete, unused: true
    const cwdG3 = mkdtempSync(join(temp, `r3-m1-g3-${engineMode.label}-`));
    put(join(cwdG3, "project.godot"), "[application]\n");
    put(join(cwdG3, "art", "item.png"));
    put(join(cwdG3, "art", "item.png.import"), [
      "[remap]",
      'importer="texture"',
      'type="StreamTexture"',
      'path="res://.import/item.png-abc.stex"',
      "",
      "[deps]",
      'source_file="res://art/item.png"',
      "",
      "[params]",
      "; uid=commented-out",
    ].join("\n"));

    const rG3 = await scanDarkroomUsage(cwdG3, "art/item.png", { rg: engineMode.rg });
    assert.equal(rG3.ok, true);
    assert.equal(rG3.state, "none-found", engineMode.label);
    assert.equal(rG3.unused, true, engineMode.label);
    assert.equal(rG3.incomplete, false, engineMode.label);
    assert.deepEqual(rG3.incompleteReasons, [], engineMode.label);
  }
});

test("Round 3 M2: isCredentialFile covers .envrc and common credential names case-insensitively; previews withheld, uses counted", async () => {
  const credentialSamples = [
    ".envrc",
    ".ENVRC",
    ".envrc.local",
    "sub/.npmrc",
    ".NETRC",
    "_netrc",
    ".pypirc",
    ".git-credentials",
    ".git_credentials",
    "cert.PEM",
    "tls.KEY",
    "bundle.P12",
    "app.KEYSTORE",
    "keys/ID_RSA",
    "keys/id_ed25519_sk.pub",
    "config/my_credentials.json",
    "config/prod-secrets.yaml",
    "config/app.secrets.toml",
    "local.env",
    "api_keys.json",
    ".vault-token",
    ".s3cfg",
  ];
  for (const sample of credentialSamples) {
    assert.equal(isCredentialFile(sample), true, `expected credential file: ${sample}`);
  }
  assert.equal(isCredentialFile("scenes/secrets.tscn"), false);
  assert.equal(isCredentialFile("scripts/auth.gd"), false);
  assert.equal(isCredentialFile("src/App.tsx"), false);

  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    const cwd = mkdtempSync(join(temp, `r3-m2-${engineMode.label}-`));
    const secretVal = "TOP_SECRET_ENVRC_VALUE_42";
    put(join(cwd, "art", "brand", "logo.png"));
    put(join(cwd, ".envrc"), `export TOKEN=${secretVal} # art/brand/logo.png\n`);
    put(join(cwd, ".NPMRC"), `//reg/:_authToken=${secretVal} # art/brand/logo.png\n`);
    put(join(cwd, "ID_RSA"), `${secretVal} art/brand/logo.png\n`);
    put(join(cwd, "prod-secrets.yaml"), `key: ${secretVal}\nlogo: art/brand/logo.png\n`);

    const res = await scanDarkroomUsage(cwd, "art/brand/logo.png", { rg: engineMode.rg });
    assert.equal(res.ok, true);
    assert.equal(res.state, "used", engineMode.label);
    assert.equal(res.unused, false, engineMode.label);
    assert.equal(JSON.stringify(res).includes(secretVal), false, `${engineMode.label}: secret leaked`);
    const byFile = new Map(res.usedBy.map((u) => [u.file, u]));
    for (const f of [".envrc", ".NPMRC", "ID_RSA", "prod-secrets.yaml"]) {
      assert.ok(byFile.has(f), `${engineMode.label}: missing ${f}`);
      assert.equal(byFile.get(f).preview, null, `${engineMode.label}: ${f} preview must be null`);
      assert.equal(byFile.get(f).redacted, true, `${engineMode.label}: ${f} must be redacted`);
    }
  }
});

test("Round 3 L1: node_modules stays skipped without marking incomplete and is reported in result.skipped", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    const cwd = mkdtempSync(join(temp, `r3-l1-${engineMode.label}-`));
    put(join(cwd, "art", "orphan.png"));
    put(join(cwd, "node_modules", "pkg", "index.js"), '"art/orphan.png"\n');
    put(join(cwd, "packages", "web", "node_modules", "dep", "index.js"), '"art/orphan.png"\n');

    const res = await scanDarkroomUsage(cwd, "art/orphan.png", { rg: engineMode.rg });
    assert.equal(res.ok, true);
    assert.equal(res.state, "none-found", engineMode.label);
    assert.equal(res.unused, true, engineMode.label);
    assert.equal(res.incomplete, false, engineMode.label);
    assert.deepEqual(res.skipped, ["node_modules", "packages/web/node_modules"], engineMode.label);

    const cwdClean = mkdtempSync(join(temp, `r3-l1-clean-${engineMode.label}-`));
    put(join(cwdClean, "art", "orphan.png"));
    const rClean = await scanDarkroomUsage(cwdClean, "art/orphan.png", { rg: engineMode.rg });
    assert.deepEqual(rClean.skipped, [], engineMode.label);
  }
});

test("Round 3 L2: deadline starts before the guard walk and stops guard walk on timeout or abort", async () => {
  const cwd = mkdtempSync(join(temp, "r3-l2-"));
  put(join(cwd, "art", "orphan.png"));
  put(join(cwd, "scripts", "a.gd"), "extends Node\n");

  const reasons = [];
  await inspectProjectGuards(cwd, (r) => reasons.push(r), { deadline: Date.now() - 1 });
  assert.deepEqual(reasons, ["timeout"]);

  const ac = new AbortController();
  ac.abort();
  const abortReasons = [];
  await inspectProjectGuards(cwd, (r) => abortReasons.push(r), { signal: ac.signal });
  assert.deepEqual(abortReasons, ["aborted"]);

  // Guard walk must expire before spawning the search engine when timeoutMs is 0.
  const sentinel = join(cwd, ".search-ran");
  const spyRg = makeFakeRg(
    "fake-rg-spy-l2",
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(sentinel)}, "yes"); process.exit(1);`,
  );
  const res = await scanDarkroomUsage(cwd, "art/orphan.png", { timeoutMs: 0, rg: spyRg });
  assert.equal(res.ok, true);
  assert.equal(res.state, "incomplete");
  assert.equal(res.unused, false);
  assert.equal(res.inGame, "unsure");
  assert.ok(res.incompleteReasons.includes("timeout"));
  const { existsSync } = await import("node:fs");
  assert.equal(existsSync(sentinel), false, "search must not start after guard walk deadline expires");
});

test("Round 3 audit: unreadable file marks incomplete/unsure in both rg and git-grep (even when git grep exits 0 or 1)", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("root can read chmod 000 files");
    return;
  }
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    const cwd = mkdtempSync(join(temp, `r3-unreadable-${engineMode.label}-`));
    t.after(() => {
      try { chmodSync(join(cwd, "scenes", "locked.tscn"), 0o644); } catch {}
    });
    put(join(cwd, "art", "orphan.png"));
    const locked = put(join(cwd, "scenes", "locked.tscn"), '[ext_resource type="Texture2D" path="res://art/orphan.png" id="1"]\n');
    chmodSync(locked, 0o000);

    const res = await scanDarkroomUsage(cwd, "art/orphan.png", { rg: engineMode.rg });
    assert.equal(res.ok, true);
    assert.equal(res.state, "incomplete", `${engineMode.label}: ${JSON.stringify(res)}`);
    assert.equal(res.unused, false, engineMode.label);
    assert.equal(res.inGame, "unsure", engineMode.label);
    assert.ok(res.incompleteReasons.includes("unreadable-file"), `${engineMode.label}: ${JSON.stringify(res.incompleteReasons)}`);
  }
});

test("Round 4 H1: partially runtime-built filenames read as maybe/unsure without matching unrelated static siblings", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    const cases = [
      {
        label: "gdscript printf format",
        asset: "art/walk_01.png",
        file: "scripts/anim.gd",
        code: 'var t = load("res://art/walk_%02d.png" % 1)\n',
      },
      {
        label: "gdscript concat prefix",
        asset: "art/chars/hero_1.png",
        file: "scripts/hero.gd",
        code: 'var t = load("res://art/chars/hero_" + str(i) + ".png")\n',
      },
      {
        label: "template interpolation inside filename",
        asset: "art/chars/hero_2.png",
        file: "src/load.ts",
        code: "const p = `res://art/chars/hero_${i}.png`;\n",
      },
      {
        label: "prefix literal of target filename",
        asset: "art/walk_01.png",
        file: "scripts/prefix.gd",
        code: 'const PREFIX = "res://art/walk_"\n',
      },
      {
        label: "dynamic child segment format",
        asset: "art/hero/walk.png",
        file: "scripts/theme.gd",
        code: 'var t = load("res://art/%s/walk.png" % theme)\n',
      },
    ];
    for (const c of cases) {
      const cwd = mkdtempSync(join(temp, `r4-h1-hit-${engineMode.label}-`));
      put(join(cwd, "project.godot"), "[application]\n");
      put(join(cwd, c.asset));
      put(join(cwd, c.file), c.code);
      const res = await scanDarkroomUsage(cwd, c.asset, { rg: engineMode.rg });
      assert.equal(res.ok, true);
      assert.equal(res.state, "maybe", `${engineMode.label} [${c.label}]: ${JSON.stringify(res)}`);
      assert.equal(res.inGame, "unsure", `${engineMode.label} [${c.label}]`);
      assert.equal(res.unused, false, `${engineMode.label} [${c.label}]`);
      assert.equal(res.incomplete, false, `${engineMode.label} [${c.label}]`);
      assert.ok(res.possibleUses.length >= 1, `${engineMode.label} [${c.label}]`);
    }

    // Negative: unrelated static files in the same folder or subfolder must NOT trigger a folder mention.
    const cwdNeg = mkdtempSync(join(temp, `r4-h1-neg-${engineMode.label}-`));
    put(join(cwdNeg, "project.godot"), "[application]\n");
    put(join(cwdNeg, "art", "walk_01.png"));
    put(join(cwdNeg, "scripts", "other.gd"), [
      'var a = load("res://art/other.png")',
      'var b = "art/different.png"',
      'var c = "res://art/sub/" + name',
      'var d = "res://art/other.png"',
    ].join("\n") + "\n");
    const rNeg = await scanDarkroomUsage(cwdNeg, "art/walk_01.png", { rg: engineMode.rg });
    assert.equal(rNeg.ok, true);
    assert.equal(rNeg.state, "none-found", `${engineMode.label}: ${JSON.stringify(rNeg.possibleUses)}`);
    assert.equal(rNeg.unused, true, engineMode.label);
    assert.equal(rNeg.inGame, "no", engineMode.label);
    assert.deepEqual(rNeg.possibleUses, []);
  }
});

test("Round 4 M1: folder checks handle public/, static/, and relative ./ and ../ folder literals", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    // 1. public/assets/sprites/hero.png with "assets/sprites/" + key + ".png"
    const cwdPub = mkdtempSync(join(temp, `r4-m1-pub-${engineMode.label}-`));
    put(join(cwdPub, "public", "assets", "sprites", "hero.png"));
    put(join(cwdPub, "src", "game.ts"), 'this.load.image(key, "assets/sprites/" + key + ".png");\n');
    const rPub = await scanDarkroomUsage(cwdPub, "public/assets/sprites/hero.png", { rg: engineMode.rg });
    assert.equal(rPub.ok, true);
    assert.equal(rPub.state, "maybe", `${engineMode.label} public/: ${JSON.stringify(rPub)}`);
    assert.equal(rPub.unused, false, engineMode.label);
    assert.equal(rPub.inGame, "unsure", engineMode.label);
    assert.equal(rPub.possibleUses[0]?.file, "src/game.ts");

    // 1b. static/assets/sprites/hero.png with "assets/sprites/" + key + ".png"
    const cwdStatic = mkdtempSync(join(temp, `r4-m1-static-${engineMode.label}-`));
    put(join(cwdStatic, "static", "assets", "sprites", "hero.png"));
    put(join(cwdStatic, "src", "game.ts"), 'this.load.image(key, "assets/sprites/" + key + ".png");\n');
    const rStatic = await scanDarkroomUsage(cwdStatic, "static/assets/sprites/hero.png", { rg: engineMode.rg });
    assert.equal(rStatic.ok, true);
    assert.equal(rStatic.state, "maybe", `${engineMode.label} static/: ${JSON.stringify(rStatic)}`);
    assert.equal(rStatic.unused, false, engineMode.label);
    assert.equal(rStatic.inGame, "unsure", engineMode.label);

    // 2. src/assets/icons/a.png with import.meta.glob("./assets/icons/*.png")
    const cwdGlob = mkdtempSync(join(temp, `r4-m1-glob-${engineMode.label}-`));
    put(join(cwdGlob, "src", "assets", "icons", "a.png"));
    put(join(cwdGlob, "src", "main.ts"), 'const icons = import.meta.glob("./assets/icons/*.png");\n');
    const rGlob = await scanDarkroomUsage(cwdGlob, "src/assets/icons/a.png", { rg: engineMode.rg });
    assert.equal(rGlob.ok, true);
    assert.equal(rGlob.state, "maybe", `${engineMode.label} glob: ${JSON.stringify(rGlob)}`);
    assert.equal(rGlob.unused, false, engineMode.label);
    assert.equal(rGlob.inGame, "unsure", engineMode.label);
    assert.deepEqual(rGlob.possibleUses.map((u) => [u.file, u.line, u.folder]), [["src/main.ts", 1, "src/assets/icons"]]);

    // 3. src/assets/hero.png with new URL(`./assets/${name}.png`, import.meta.url)
    const cwdUrl = mkdtempSync(join(temp, `r4-m1-url-${engineMode.label}-`));
    put(join(cwdUrl, "src", "assets", "hero.png"));
    put(join(cwdUrl, "src", "main.ts"), "const u = new URL(`./assets/${name}.png`, import.meta.url);\n");
    const rUrl = await scanDarkroomUsage(cwdUrl, "src/assets/hero.png", { rg: engineMode.rg });
    assert.equal(rUrl.ok, true);
    assert.equal(rUrl.state, "maybe", `${engineMode.label} url: ${JSON.stringify(rUrl)}`);
    assert.equal(rUrl.unused, false, engineMode.label);
    assert.equal(rUrl.inGame, "unsure", engineMode.label);
    assert.deepEqual(rUrl.possibleUses.map((u) => [u.file, u.line, u.folder]), [["src/main.ts", 1, "src/assets"]]);

    // Negative: relative ./assets/ from an unrelated directory must NOT match src/assets/hero.png
    const cwdRelNeg = mkdtempSync(join(temp, `r4-m1-neg-${engineMode.label}-`));
    put(join(cwdRelNeg, "src", "assets", "hero.png"));
    put(join(cwdRelNeg, "other", "main.ts"), "const u = new URL(`./assets/${name}.png`, import.meta.url);\n");
    put(join(cwdRelNeg, "src", "sub", "main.ts"), "const u = new URL(`./assets/${name}.png`, import.meta.url);\n");
    const rRelNeg = await scanDarkroomUsage(cwdRelNeg, "src/assets/hero.png", { rg: engineMode.rg });
    assert.equal(rRelNeg.ok, true);
    assert.equal(rRelNeg.state, "none-found", `${engineMode.label}: ${JSON.stringify(rRelNeg.possibleUses)}`);
    assert.equal(rRelNeg.unused, true, engineMode.label);
    assert.deepEqual(rRelNeg.possibleUses, []);
  }
});

test("Round 4 L1: URL-encoded asset filenames match direct references with path disambiguation", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    const cwd = mkdtempSync(join(temp, `r4-l1-${engineMode.label}-`));
    put(join(cwd, "art", "my hero.png"));
    put(join(cwd, "index.html"), '<img src="art/my%20hero.png" />\n');
    put(join(cwd, "other.html"), '<img src="other/my%20hero.png" />\n');
    put(join(cwd, "traversal.html"), '<img src="art/..%2fmy%20hero.png" />\n');

    const res = await scanDarkroomUsage(cwd, "art/my hero.png", { rg: engineMode.rg });
    assert.equal(res.ok, true);
    assert.equal(res.state, "used", `${engineMode.label}: ${JSON.stringify(res)}`);
    assert.equal(res.inGame, "yes", engineMode.label);
    assert.equal(res.unused, false, engineMode.label);
    assert.equal(res.incomplete, false, engineMode.label);
    assert.deepEqual(
      res.usedBy.map((u) => [u.file, u.line, u.matchKind, u.kind]),
      [["index.html", 1, "html-attr", "game"]],
    );
  }
});

test("exported game packs (*.pck) and root build/dist/export dirs are ignored without hiding nested source dirs", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    // 1. Orphan image referenced only in build/*.pck, dist/*.pck, export/*.pck, nested *.PCK, and root build/dist/export outputs
    const cwd = mkdtempSync(join(temp, `pck-ignore-${engineMode.label}-`));
    put(join(cwd, "project.godot"), "[application]\n");
    put(join(cwd, "art", "orphan.png"));
    put(join(cwd, "build", "game.pck"), Buffer.concat([Buffer.from("GDPC\x02\x00\x00\x00"), Buffer.from("res://art/orphan.png\n")]));
    put(join(cwd, "build", "game.js"), 'const img = "res://art/orphan.png";\n');
    put(join(cwd, "dist", "app.pck"), "res://art/orphan.png\n");
    put(join(cwd, "dist", "bundle.js"), 'const img = "res://art/orphan.png";\n');
    put(join(cwd, "export", "demo.pck"), "res://art/orphan.png\n");
    put(join(cwd, "export", "index.html"), '<img src="art/orphan.png" />\n');
    put(join(cwd, "release.PCK"), "res://art/orphan.png\n");
    put(join(cwd, "sub", "archive.pck"), "res://art/orphan.png\n");

    const rIgnored = await scanDarkroomUsage(cwd, "art/orphan.png", { rg: engineMode.rg });
    assert.equal(rIgnored.ok, true);
    assert.equal(rIgnored.state, "none-found", `${engineMode.label}: ${JSON.stringify(rIgnored)}`);
    assert.equal(rIgnored.unused, true, engineMode.label);
    assert.equal(rIgnored.inGame, "no", engineMode.label);
    assert.equal(rIgnored.incomplete, false, engineMode.label);
    assert.deepEqual(rIgnored.usedBy, [], engineMode.label);
    assert.deepEqual(rIgnored.possibleUses, [], engineMode.label);
    assert.deepEqual(rIgnored.skipped, ["build", "dist", "export"], engineMode.label);

    // 2. Nested source dirs named build/export and root build.mjs must still be scanned.
    const cwdSrc = mkdtempSync(join(temp, `pck-src-${engineMode.label}-`));
    put(join(cwdSrc, "project.godot"), "[application]\n");
    put(join(cwdSrc, "art", "real.png"));
    put(join(cwdSrc, "src", "export", "helper.ts"), 'import real from "../../art/real.png";\n');
    put(join(cwdSrc, "scenes", "build", "tower.tscn"), '[ext_resource type="Texture2D" path="res://art/real.png" id="1"]\n');
    put(join(cwdSrc, "build.mjs"), 'export const icon = "art/real.png";\n');
    put(join(cwdSrc, "build", "stale.pck"), "res://art/real.png\n");

    const rSrc = await scanDarkroomUsage(cwdSrc, "art/real.png", { rg: engineMode.rg });
    assert.equal(rSrc.ok, true);
    assert.equal(rSrc.state, "used", `${engineMode.label}: ${JSON.stringify(rSrc)}`);
    assert.equal(rSrc.inGame, "yes", engineMode.label);
    assert.deepEqual(
      rSrc.usedBy.map((u) => u.file),
      ["build.mjs", "scenes/build/tower.tscn", "src/export/helper.ts"],
      engineMode.label,
    );

    // 3. Stale build/game.pck mentioning a data file must not mark an unread data file as game-used.
    const cwdData = mkdtempSync(join(temp, `pck-data-${engineMode.label}-`));
    put(join(cwdData, "art", "item.png"));
    put(join(cwdData, "data", "items.json"), '{"icon":"art/item.png"}\n');
    put(join(cwdData, "build", "game.pck"), "data/items.json\n");
    put(join(cwdData, "dist", "bundle.js"), "data/items.json\n");

    const rData = await scanDarkroomUsage(cwdData, "art/item.png", { rg: engineMode.rg });
    assert.equal(rData.ok, true);
    assert.equal(rData.state, "used", engineMode.label);
    assert.equal(rData.inGame, "no", `${engineMode.label}: ${JSON.stringify(rData)}`);
    assert.deepEqual(rData.usedBy.map((u) => [u.file, u.kind]), [["data/items.json", "listed"]]);

    // 4. Symlink named "build" at root still fails closed as incomplete/unsure (not skipped).
    const cwdSym = mkdtempSync(join(temp, `pck-sym-${engineMode.label}-`));
    const outside = mkdtempSync(join(temp, `pck-sym-out-${engineMode.label}-`));
    put(join(cwdSym, "art", "hero.png"));
    symlinkSync(outside, join(cwdSym, "build"), "dir");

    const rSym = await scanDarkroomUsage(cwdSym, "art/hero.png", { rg: engineMode.rg });
    assert.equal(rSym.ok, true);
    assert.equal(rSym.state, "incomplete", engineMode.label);
    assert.equal(rSym.unused, false, engineMode.label);
    assert.ok(rSym.incompleteReasons.includes("symlink-dir"), `${engineMode.label}: ${JSON.stringify(rSym.incompleteReasons)}`);
  }
});

test("prefix and guard checks do not mark folders unsure, while real dynamic folder loads still do", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    // 1. Mere string/path prefix, substring, membership, and equality checks -> none-found / unused:true
    const cwdGuards = mkdtempSync(join(temp, `prefix-guards-${engineMode.label}-`));
    put(join(cwdGuards, "project.godot"), "[application]\n");
    put(join(cwdGuards, "assets", "icons", "sword.png"));
    put(join(cwdGuards, "scripts", "validate.gd"), [
      "extends Node",
      "func is_allowed(path: String) -> bool:",
      '\tif not path.begins_with("res://assets/icons/"):',
      "\t\treturn false",
      '\tif path.begins_with("res://assets/"):',
      "\t\treturn true",
      '\tif path.begins_with("res://assets/" + sub):',
      "\t\treturn true",
      '\tif path.to_lower().begins_with("res://assets/icons"):',
      "\t\treturn true",
      '\tif "res://assets/icons/" in path or "res://assets/" not in path:',
      "\t\treturn false",
      '\tif path.contains("res://assets/icons/") or path.find("res://assets/") == 0:',
      "\t\treturn true",
      '\tif path.match("res://assets/icons/*"):',
      "\t\treturn true",
      '\tvar rel = path.trim_prefix("res://assets/icons/")',
      '\treturn rel != "" and path == "res://assets/icons/"',
    ].join("\n") + "\n");
    put(join(cwdGuards, "src", "validate.ts"), [
      "export function check(p: string, sub: string) {",
      '  if (!p.startsWith("assets/")) return false;',
      '  if (!p.startsWith("assets/icons/")) return false;',
      '  if (!p.startsWith("/assets/icons/")) return false;',
      '  if (!p.startsWith("./assets/icons/")) return false;',
      '  if (!p?.startsWith("assets/" + sub)) return false;',
      "  if (p.startsWith(`assets/${sub}/`)) return false;",
      '  if (p.includes("assets/icons/") || p.indexOf("assets/") === 0) return true;',
      '  if (p === "assets/icons/" || "assets/icons/" !== p) return true;',
      '  if (p.slice(0, 7) === "assets/") return true;',
      "  return false;",
      "}",
    ].join("\n") + "\n");
    put(join(cwdGuards, "src", "Check.cs"), 'bool Ok(string p) => p.StartsWith("res://assets/icons/", StringComparison.Ordinal) || p.Contains("res://assets/");\n');

    const rGuards = await scanDarkroomUsage(cwdGuards, "assets/icons/sword.png", { rg: engineMode.rg });
    assert.equal(rGuards.ok, true);
    assert.equal(rGuards.state, "none-found", `${engineMode.label}: ${JSON.stringify(rGuards.possibleUses)}`);
    assert.equal(rGuards.unused, true, engineMode.label);
    assert.equal(rGuards.inGame, "no", engineMode.label);
    assert.equal(rGuards.incomplete, false, engineMode.label);
    assert.deepEqual(rGuards.possibleUses, [], engineMode.label);

    // Also verify relative ./assets/icons/ prefix check on src/assets/icons/sword.png
    const cwdRelGuard = mkdtempSync(join(temp, `prefix-rel-${engineMode.label}-`));
    put(join(cwdRelGuard, "src", "assets", "icons", "sword.png"));
    put(join(cwdRelGuard, "src", "guard.ts"), 'export const isIcon = (p: string) => p.startsWith("./assets/icons/");\n');
    const rRelGuard = await scanDarkroomUsage(cwdRelGuard, "src/assets/icons/sword.png", { rg: engineMode.rg });
    assert.equal(rRelGuard.ok, true);
    assert.equal(rRelGuard.state, "none-found", `${engineMode.label}: ${JSON.stringify(rRelGuard.possibleUses)}`);
    assert.equal(rRelGuard.unused, true, engineMode.label);
    assert.equal(rRelGuard.inGame, "no", engineMode.label);

    // 2. Same line containing BOTH a prefix check AND a real load MUST still report maybe/unsure
    const cwdBoth = mkdtempSync(join(temp, `prefix-and-load-${engineMode.label}-`));
    put(join(cwdBoth, "project.godot"), "[application]\n");
    put(join(cwdBoth, "assets", "icons", "sword.png"));
    put(join(cwdBoth, "scripts", "both.gd"), 'if path.begins_with("res://assets/") and load("res://assets/icons/" + id + ".png") != null: pass\n');
    const rBoth = await scanDarkroomUsage(cwdBoth, "assets/icons/sword.png", { rg: engineMode.rg });
    assert.equal(rBoth.ok, true);
    assert.equal(rBoth.state, "maybe", `${engineMode.label}: ${JSON.stringify(rBoth)}`);
    assert.equal(rBoth.inGame, "unsure", engineMode.label);
    assert.equal(rBoth.unused, false, engineMode.label);

    // 3. Genuine dynamic folder loads STILL mark images maybe/unsure
    const loadCases = [
      { label: "DirAccess.open", asset: "assets/icons/sword.png", file: "scripts/dir.gd", code: 'var d = DirAccess.open("res://assets/icons")\n' },
      { label: "DirAccess.get_files_at", asset: "assets/icons/sword.png", file: "scripts/dir.gd", code: 'var files = DirAccess.get_files_at("res://assets/icons/")\n' },
      { label: "dynamic load concat", asset: "assets/icons/sword.png", file: "scripts/load.gd", code: 'var t = load("res://assets/icons/" + id + ".png")\n' },
      { label: "load result checked with begins_with", asset: "assets/icons/sword.png", file: "scripts/load.gd", code: 'if str(load("res://assets/icons/" + id)).begins_with("x"): pass\n' },
      { label: "import.meta.glob", asset: "src/assets/icons/sword.png", file: "src/main.ts", code: 'const icons = import.meta.glob("./assets/icons/*.png");\n' },
      { label: "ResourceLoader.load", asset: "assets/icons/sword.png", file: "scripts/load.gd", code: 'var r = ResourceLoader.load("res://assets/icons/%s.png" % id)\n' },
      { label: "dir constant", asset: "assets/icons/sword.png", file: "scripts/const.gd", code: 'const ICON_DIR = "res://assets/icons/"\n' },
      { label: "membership check then load", asset: "assets/icons/sword.png", file: "scripts/both.gd", code: 'if "res://assets/" in path: return load("res://assets/icons/" + id + ".png")\n' },
    ];
    for (const c of loadCases) {
      const cwdLoad = mkdtempSync(join(temp, `real-load-${engineMode.label}-`));
      put(join(cwdLoad, "project.godot"), "[application]\n");
      put(join(cwdLoad, c.asset));
      put(join(cwdLoad, c.file), c.code);
      const rLoad = await scanDarkroomUsage(cwdLoad, c.asset, { rg: engineMode.rg });
      assert.equal(rLoad.ok, true);
      assert.equal(rLoad.state, "maybe", `${engineMode.label} [${c.label}]: ${JSON.stringify(rLoad)}`);
      assert.equal(rLoad.inGame, "unsure", `${engineMode.label} [${c.label}]`);
      assert.equal(rLoad.unused, false, `${engineMode.label} [${c.label}]`);
      assert.equal(rLoad.incomplete, false, `${engineMode.label} [${c.label}]`);
      assert.ok(rLoad.possibleUses.length >= 1, `${engineMode.label} [${c.label}]`);
    }
  }
});

test("rn-d33b5c01b4cb M1: crafted 64K lines stay linear (<200ms) and mark line-too-complex instead of unused", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    // 1. Repeated unmatched-quote basename tokens (> MAX_LINE_MATCHES) in a 64K+ line
    const cwdBase = mkdtempSync(join(temp, `r5-m1-base-${engineMode.label}-`));
    put(join(cwdBase, "art", "hero.png"));
    const manyBases = ('hero.png "').repeat(6500);
    assert.ok(manyBases.length >= 64_000);
    put(join(cwdBase, "src", "crafted.txt"), `${manyBases}\n`);

    const t0 = performance.now();
    const rBase = await scanDarkroomUsage(cwdBase, "art/hero.png", { rg: engineMode.rg });
    const dtBase = performance.now() - t0;
    assert.ok(dtBase < 500, `${engineMode.label} base 64K took ${dtBase.toFixed(1)}ms`);
    assert.equal(rBase.ok, true);
    assert.equal(rBase.state, "incomplete", `${engineMode.label}: ${JSON.stringify(rBase)}`);
    assert.equal(rBase.unused, false, engineMode.label);
    assert.equal(rBase.inGame, "unsure", engineMode.label);
    assert.ok(rBase.incompleteReasons.includes("line-too-complex"), `${engineMode.label}: ${JSON.stringify(rBase.incompleteReasons)}`);
    assert.equal(rBase.note.includes("line-too-complex"), false, `${engineMode.label}: ${rBase.note}`);
    assert.match(rBase.note, /line was too complex/i, `${engineMode.label}: ${rBase.note}`);

    // 2. Repeated folder/subfolder tokens (> MAX_LINE_MATCHES) in a 64K+ line hitting lineMentionsFolder/isDynamicAfterSlash
    const cwdFolder = mkdtempSync(join(temp, `r5-m1-dir-${engineMode.label}-`));
    put(join(cwdFolder, "project.godot"), "[application]\n");
    put(join(cwdFolder, "art", "chars", "hero.png"));
    const manyFolders = 'res://art/chars/sub/ '.repeat(3500);
    assert.ok(manyFolders.length >= 64_000);
    put(join(cwdFolder, "src", "crafted.txt"), `${manyFolders}\n`);

    const t1 = performance.now();
    const rFolder = await scanDarkroomUsage(cwdFolder, "art/chars/hero.png", { rg: engineMode.rg });
    const dtFolder = performance.now() - t1;
    assert.ok(dtFolder < 500, `${engineMode.label} folder 64K took ${dtFolder.toFixed(1)}ms`);
    assert.equal(rFolder.ok, true);
    assert.equal(rFolder.state, "incomplete", `${engineMode.label}: ${JSON.stringify(rFolder)}`);
    assert.equal(rFolder.unused, false, engineMode.label);
    assert.ok(rFolder.incompleteReasons.includes("line-too-complex"), `${engineMode.label}: ${JSON.stringify(rFolder.incompleteReasons)}`);

    // 3. Unclosed quote followed by 64K of non-quote chars + repeated tokens stays fast with linear scanState
    const cwdUnclosed = mkdtempSync(join(temp, `r5-m1-unclosed-${engineMode.label}-`));
    put(join(cwdUnclosed, "project.godot"), "[application]\n");
    put(join(cwdUnclosed, "art", "chars", "hero.png"));
    const unclosedLine = '"' + "x".repeat(60_000) + ' "art/chars/sub/'.repeat(200);
    put(join(cwdUnclosed, "src", "unclosed.txt"), `${unclosedLine}\n`);

    const t2 = performance.now();
    const rUnclosed = await scanDarkroomUsage(cwdUnclosed, "art/chars/hero.png", { rg: engineMode.rg });
    const dtUnclosed = performance.now() - t2;
    assert.ok(dtUnclosed < 500, `${engineMode.label} unclosed 64K took ${dtUnclosed.toFixed(1)}ms`);
    assert.equal(rUnclosed.ok, true);
    assert.equal(rUnclosed.state, "none-found", engineMode.label);
    assert.equal(rUnclosed.unused, true, engineMode.label);
    assert.equal(rUnclosed.incomplete, false, engineMode.label);

    // 4. Lower custom maxLineMatches cap triggers line-too-complex cleanly
    const cwdCap = mkdtempSync(join(temp, `r5-m1-cap-${engineMode.label}-`));
    put(join(cwdCap, "art", "hero.png"));
    put(join(cwdCap, "src", "small.txt"), "hero.pngx ".repeat(10) + "\n");
    const rCap = await scanDarkroomUsage(cwdCap, "art/hero.png", { rg: engineMode.rg, maxLineMatches: 5 });
    assert.equal(rCap.state, "incomplete");
    assert.equal(rCap.unused, false);
    assert.ok(rCap.incompleteReasons.includes("line-too-complex"));
  }

  // Tight benchmark directly on a crafted 64K line (single rg run, excluding engine spawn overhead)
  const benchCwd = mkdtempSync(join(temp, "r5-m1-bench-"));
  put(join(benchCwd, "art", "hero.png"));
  const crafted = `${'"art/sub/ '.repeat(4000)}${"z".repeat(24_000)}${'hero.pngx '.repeat(300)}`;
  put(join(benchCwd, "src", "bench.txt"), `${crafted}\n`);
  assert.ok(MAX_LINE_MATCHES >= 1024);
  const start = performance.now();
  const benchRes = await scanDarkroomUsage(benchCwd, "art/hero.png");
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 200, `crafted 64K scan must complete under 200ms, took ${elapsed.toFixed(1)}ms`);
  assert.equal(benchRes.ok, true);
  assert.equal(benchRes.state, "incomplete");
  assert.equal(benchRes.unused, false);
  assert.ok(benchRes.incompleteReasons.includes("line-too-complex"));
  assert.equal(benchRes.note.includes("line-too-complex"), false);
});

test("Hub837 M1/L4: long delimiter-free prefix before repeated matches stays fast (<200ms) and marks line-too-complex", async () => {
  const cwd = mkdtempSync(join(temp, "hub837-m1-longtok-"));
  put(join(cwd, "art", "hero.png"));
  const longTokenLine = "A".repeat(46_000) + "hero.png?".repeat(2_000);
  put(join(cwd, "src", "longtok.txt"), `${longTokenLine}\n`);

  const start = performance.now();
  const res = await scanDarkroomUsage(cwd, "art/hero.png");
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 200, `long delimiter-free 64K scan must complete under 200ms, took ${elapsed.toFixed(1)}ms`);
  assert.equal(res.ok, true);
  assert.equal(res.state, "incomplete");
  assert.equal(res.unused, false);
  assert.equal(res.inGame, "unsure");
  assert.ok(res.incompleteReasons.includes("line-too-complex"), JSON.stringify(res.incompleteReasons));
  assert.equal(res.note.includes("line-too-complex"), false, res.note);
  assert.match(res.note, /line was too complex/i, res.note);

  const cwd400k = mkdtempSync(join(temp, "hub837-m1-400k-"));
  put(join(cwd400k, "art", "hero.png"));
  const line400k = "A".repeat(400_000) + "hero.png?".repeat(500);
  put(join(cwd400k, "src", "huge.txt"), `${line400k}\n`);

  const start400 = performance.now();
  const res400 = await scanDarkroomUsage(cwd400k, "art/hero.png");
  const elapsed400 = performance.now() - start400;
  assert.ok(elapsed400 < 200, `400K delimiter-free scan must complete under 200ms, took ${elapsed400.toFixed(1)}ms`);
  assert.equal(res400.ok, true);
  assert.equal(res400.state, "incomplete");
  assert.equal(res400.unused, false);
  assert.ok(res400.incompleteReasons.includes("line-too-complex"), JSON.stringify(res400.incompleteReasons));
  assert.equal(res400.note.includes("line-too-complex"), false, res400.note);
});

test("rn-d33b5c01b4cb L1: deep folders exceeding MAX_REL_SUBPATHS mark deep-folder-subpaths instead of unused", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    // 6 directory segments => 15 relative subpath pairs > MAX_REL_SUBPATHS (12)
    const cwdDeep = mkdtempSync(join(temp, `r5-l1-deep-${engineMode.label}-`));
    put(join(cwdDeep, "a", "b", "c", "d", "e", "f", "hero.png"));
    const rDeep = await scanDarkroomUsage(cwdDeep, "a/b/c/d/e/f/hero.png", { rg: engineMode.rg });
    assert.equal(rDeep.ok, true);
    assert.equal(rDeep.state, "incomplete", `${engineMode.label}: ${JSON.stringify(rDeep)}`);
    assert.equal(rDeep.unused, false, engineMode.label);
    assert.equal(rDeep.inGame, "unsure", engineMode.label);
    assert.equal(rDeep.incomplete, true, engineMode.label);
    assert.ok(rDeep.incompleteReasons.includes("deep-folder-subpaths"), `${engineMode.label}: ${JSON.stringify(rDeep.incompleteReasons)}`);
    assert.equal(rDeep.note.includes("deep-folder-subpaths"), false, `${engineMode.label}: ${rDeep.note}`);
    assert.match(rDeep.note, /folder nesting was too deep/i, `${engineMode.label}: ${rDeep.note}`);

    // 5 directory segments => 10 relative subpath pairs <= MAX_REL_SUBPATHS (12)
    const cwdOk = mkdtempSync(join(temp, `r5-l1-ok-${engineMode.label}-`));
    put(join(cwdOk, "a", "b", "c", "d", "e", "hero.png"));
    const rOk = await scanDarkroomUsage(cwdOk, "a/b/c/d/e/hero.png", { rg: engineMode.rg });
    assert.equal(rOk.ok, true);
    assert.equal(rOk.state, "none-found", `${engineMode.label}: ${JSON.stringify(rOk)}`);
    assert.equal(rOk.unused, true, engineMode.label);
    assert.equal(rOk.incomplete, false, engineMode.label);
    assert.deepEqual(rOk.incompleteReasons, [], engineMode.label);
  }
});

test("rn-d33b5c01b4cb L2: lowercase/mixed-case percent-encoding and percent-encoded folder names match safely", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    // 1. Lowercase & mixed-case percent-encoded basename + percent-encoded folder name
    const cwd = mkdtempSync(join(temp, `r5-l2-${engineMode.label}-`));
    put(join(cwd, "my art", "héro.png"));
    put(join(cwd, "lower.html"), '<img src="my art/h%c3%a9ro.png" />\n');
    put(join(cwd, "mixed.html"), '<img src="my%20art/h%c3%A9ro.png" />\n');
    put(join(cwd, "bad-traversal.html"), '<img src="my%20art/%2e%2e/my%20art/h%c3%a9ro.png" />\n');
    put(join(cwd, "bad-slash.html"), '<img src="my%20art/..%2fh%c3%a9ro.png" />\n');
    put(join(cwd, "wrong-dir.html"), '<img src="other%20art/h%c3%a9ro.png" />\n');

    const res = await scanDarkroomUsage(cwd, "my art/héro.png", { rg: engineMode.rg });
    assert.equal(res.ok, true);
    assert.equal(res.state, "used", `${engineMode.label}: ${JSON.stringify(res)}`);
    assert.equal(res.inGame, "yes", engineMode.label);
    assert.equal(res.unused, false, engineMode.label);
    assert.equal(res.incomplete, false, engineMode.label);
    assert.deepEqual(
      res.usedBy.map((u) => [u.file, u.line, u.matchKind]),
      [
        ["bad-traversal.html", 1, "html-attr"],
        ["lower.html", 1, "html-attr"],
        ["mixed.html", 1, "html-attr"],
      ],
      engineMode.label,
    );

    // 2. Percent-encoded folder name with plain ASCII basename
    const cwdFolder = mkdtempSync(join(temp, `r5-l2-folder-${engineMode.label}-`));
    put(join(cwdFolder, "my art", "hero.png"));
    put(join(cwdFolder, "index.html"), '<img src="my%20art/hero.png" />\n');
    put(join(cwdFolder, "other.html"), '<img src="other%20art/hero.png" />\n');
    put(join(cwdFolder, "traversal.html"), '<img src="my%20art/%2e%2e/my%20art/hero.png" />\n');

    const rFolder = await scanDarkroomUsage(cwdFolder, "my art/hero.png", { rg: engineMode.rg });
    assert.equal(rFolder.ok, true);
    assert.equal(rFolder.state, "used", `${engineMode.label}: ${JSON.stringify(rFolder)}`);
    assert.equal(rFolder.unused, false, engineMode.label);
    assert.deepEqual(rFolder.usedBy.map((u) => u.file), ["index.html", "traversal.html"], engineMode.label);

    // 2b. Hub837 M2: leading percent-encoded dot segment (%2e/...) resolves like a browser
    const cwdDot = mkdtempSync(join(temp, `hub837-m2-dot-${engineMode.label}-`));
    put(join(cwdDot, "art", "héro.png"));
    put(join(cwdDot, "dot.html"), '<img src="%2e/art/h%C3%A9ro.png" />\n');
    const rDot = await scanDarkroomUsage(cwdDot, "art/héro.png", { rg: engineMode.rg });
    assert.equal(rDot.ok, true);
    assert.equal(rDot.state, "used", `${engineMode.label}: ${JSON.stringify(rDot)}`);
    assert.equal(rDot.inGame, "yes", engineMode.label);
    assert.equal(rDot.unused, false, engineMode.label);
    assert.equal(rDot.incomplete, false, engineMode.label);
    assert.deepEqual(
      rDot.usedBy.map((u) => [u.file, u.line, u.matchKind]),
      [["dot.html", 1, "html-attr"]],
      engineMode.label,
    );

    // 3. Wrong-case decoded basename must NOT be reported as a direct match (usedBy empty).
    // (Note: the folder pass may still conservatively flag `maybe` because `%c` resembles a format specifier.)
    const cwdCase = mkdtempSync(join(temp, `r5-l2-case-${engineMode.label}-`));
    put(join(cwdCase, "art", "Héro.png"));
    put(join(cwdCase, "wrong.html"), '<img src="art/h%c3%a9ro.png" />\n');
    const rCase = await scanDarkroomUsage(cwdCase, "art/Héro.png", { rg: engineMode.rg });
    assert.equal(rCase.ok, true);
    assert.deepEqual(rCase.usedBy, [], `${engineMode.label}: ${JSON.stringify(rCase)}`);
    assert.notEqual(rCase.state, "used", `${engineMode.label}: ${JSON.stringify(rCase)}`);
  }
});

test("rn-d33b5c01b4cb L4: unquoted partial prefixes in .cfg/.ini trigger maybe without matching static siblings", async () => {
  const engines = [
    ...(findRg() ? [{ label: "rg", rg: findRg() }] : []),
    { label: "git-grep", rg: null },
  ];
  for (const engineMode of engines) {
    const cases = [
      { label: "res:// partial prefix", file: "config/chars.cfg", code: "path=res://art/chars/hero_\n" },
      { label: "rel partial prefix", file: "config/chars.ini", code: "path=art/chars/hero_\n" },
      { label: "partial prefix with comment", file: "config/chars.ini", code: "path=res://art/chars/hero_ ; prefix\n" },
      { label: "unquoted format placeholder", file: "config/chars.cfg", code: "path=res://art/chars/hero_%02d.png\n" },
      { label: "unquoted brace placeholder", file: "config/chars.cfg", code: "path=res://art/chars/hero_{id}.png\n" },
    ];
    for (const c of cases) {
      const cwd = mkdtempSync(join(temp, `r5-l4-hit-${engineMode.label}-`));
      put(join(cwd, "project.godot"), "[application]\n");
      put(join(cwd, "art", "chars", "hero_1.png"));
      put(join(cwd, c.file), c.code);
      put(join(cwd, "scripts", "loader.gd"), 'const CFG = "res://config/chars.cfg"\n');
      const res = await scanDarkroomUsage(cwd, "art/chars/hero_1.png", { rg: engineMode.rg });
      assert.equal(res.ok, true);
      assert.equal(res.state, "maybe", `${engineMode.label} [${c.label}]: ${JSON.stringify(res)}`);
      assert.equal(res.unused, false, `${engineMode.label} [${c.label}]`);
      assert.equal(res.incomplete, false, `${engineMode.label} [${c.label}]`);
      assert.deepEqual(res.possibleUses.map((u) => [u.file, u.line]), [[c.file, 1]], `${engineMode.label} [${c.label}]`);
    }

    // Negative: unquoted static siblings and subfolders must NOT trigger maybe
    const cwdNeg = mkdtempSync(join(temp, `r5-l4-neg-${engineMode.label}-`));
    put(join(cwdNeg, "project.godot"), "[application]\n");
    put(join(cwdNeg, "art", "chars", "hero_1.png"));
    put(join(cwdNeg, "config", "chars.cfg"), [
      "other=res://art/chars/other.png",
      "sibling=res://art/chars/hero_2.png",
      "sub=res://art/chars/sub/hero_",
      "note=check art/chars/hero_other.png",
    ].join("\n") + "\n");
    const rNeg = await scanDarkroomUsage(cwdNeg, "art/chars/hero_1.png", { rg: engineMode.rg });
    assert.equal(rNeg.ok, true);
    assert.equal(rNeg.state, "none-found", `${engineMode.label}: ${JSON.stringify(rNeg.possibleUses)}`);
    assert.equal(rNeg.unused, true, engineMode.label);
    assert.equal(rNeg.inGame, "no", engineMode.label);
  }
});

test("rn-d33b5c01b4cb L5: inspectProjectGuards is async, yields to event loop, and still catches compressed resources & symlinks", async () => {
  const cwd = mkdtempSync(join(temp, "r5-l5-async-"));
  for (let d = 0; d < 24; d++) {
    for (let f = 0; f < 5; f++) {
      put(join(cwd, `dir_${d}`, `file_${f}.txt`), "ok\n");
    }
  }
  put(join(cwd, "packed.scn"), Buffer.concat([Buffer.from("RSCC"), Buffer.from([0x00, 0x01, 0x02])]));
  const outside = mkdtempSync(join(temp, "r5-l5-out-"));
  const outFile = put(join(outside, "ext.gd"), "extends Node\n");
  symlinkSync(outFile, join(cwd, "link.gd"));

  const reasons = [];
  let timerFiredDuringWalk = false;
  const walkPromise = inspectProjectGuards(cwd, (r) => reasons.push(r));
  assert.ok(walkPromise && typeof walkPromise.then === "function", "inspectProjectGuards must return a Promise");
  const timerPromise = new Promise((resolve) => {
    setImmediate(() => {
      timerFiredDuringWalk = true;
      resolve();
    });
  });
  await Promise.all([walkPromise, timerPromise]);
  assert.equal(timerFiredDuringWalk, true);
  assert.ok(reasons.includes("compressed-resource"), JSON.stringify(reasons));
  assert.ok(reasons.includes("symlink-file"), JSON.stringify(reasons));
});
