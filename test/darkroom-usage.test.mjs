import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  const get = (params, options) => req("/__vibesquad/darkroom/usage?" + new URLSearchParams({ cwd: dir, ...params }), options);
  return { dir, req, get };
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
  assert.equal(body.unused, false);
  assert.equal(body.truncated, false);
  assert.deepEqual(body.usedBy.map((u) => [u.file, u.line, u.matchKind]), [["src/App.tsx", 1, "import"]]);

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

test("unused asset reports unused:true and explains runtime-built names cannot be found by a static scan", async () => {
  const cwd = mkdtempSync(join(temp, "unused-"));
  put(join(cwd, "art", "orphan.png"));
  put(join(cwd, "scripts", "dynamic.gd"), 'var p = "res://art/" + name\n');

  const res = await scanDarkroomUsage(cwd, "art/orphan.png");
  assert.equal(res.ok, true);
  assert.equal(res.unused, true);
  assert.equal(res.truncated, false);
  assert.deepEqual(res.usedBy, []);
  assert.match(res.note, /no direct use found/i);
  assert.match(res.note, /runtime/i);
});

test("truncated scan returns truncated:true and NEVER claims unused:true even when filtered matches are empty", async () => {
  const cwd = mkdtempSync(join(temp, "truncated-"));
  put(join(cwd, "art", "icon.png"));
  put(join(cwd, "other", "icon.png"));
  put(join(cwd, "src", "other", "a.ts"), 'import x from "../../other/icon.png";\nimport y from "../../other/icon.png";\n');

  const res = await scanDarkroomUsage(cwd, "art/icon.png", { max: 1 });
  assert.equal(res.ok, true);
  assert.equal(res.truncated, true);
  assert.equal(res.unused, false);
  assert.deepEqual(res.usedBy, []);
  assert.match(res.note, /truncated/i);
});

test("refuses path traversal, outside-project paths, .git, symlink escapes, and invalid params", async (t) => {
  const { dir, get } = await httpFixture(t);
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

  // Symlinked .import sidecar pointing outside must be ignored (uid stays null).
  const okRes = await get({ path: "art/ok.png" });
  assert.equal(okRes.status, 200);
  const body = await okRes.json();
  assert.equal(body.uid, null);
});
