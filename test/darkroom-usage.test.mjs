import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { handleDarkroomUsage, scanDarkroomUsage } from "../server/darkroom-usage.mjs";
import { findRg } from "../server/file-search.mjs";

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

test("unused asset reports state:none-found, unused:true and ignores depth-1 top-level folder mentions", async () => {
  const cwd = mkdtempSync(join(temp, "unused-"));
  put(join(cwd, "art", "orphan.png"));
  put(join(cwd, "scripts", "dynamic.gd"), 'var p = "res://art/" + name\n');

  const res = await scanDarkroomUsage(cwd, "art/orphan.png");
  assert.equal(res.ok, true);
  assert.equal(res.state, "none-found");
  assert.equal(res.unused, true);
  assert.equal(res.truncated, false);
  assert.equal(res.incomplete, false);
  assert.deepEqual(res.incompleteReasons, []);
  assert.deepEqual(res.usedBy, []);
  assert.deepEqual(res.possibleUses, []);
  assert.match(res.note, /no direct use/i);
  assert.match(res.note, /runtime/i);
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
    put(join(cwdCat, "art", "concept", "sheet.png.uid"), 'uid://abc123 "art/concept/sheet.png"\n');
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

  // Symlinked .import sidecar pointing outside must be ignored (uid stays null).
  const okRes = await get({ path: "art/ok.png" });
  assert.equal(okRes.status, 200);
  const body = await okRes.json();
  assert.equal(body.uid, null);
});
