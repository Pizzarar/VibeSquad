import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "vite";

const vite = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom", logLevel: "silent" });
const look = await vite.ssrLoadModule("/src/stations/galleryLook.ts");
await vite.close();
const image = (path, manifest) => ({ path, name: path.split("/").pop(), kind: "image", ...(manifest && { manifest }) });

test("a project's own picture files count, without doubles, test shots or rejected art", () => {
  const pieces = look.projectPieces([
    image("art/trader/fence.png"), image("art/trader/fence@2x.png"), image("docs/shot.png"), image("art/AI_bob.png"),
    image("art/bad.png", { source: "generated", path: "art/bad.png", verdict: "REJECTED" }),
    { path: "art/a.wav", name: "a.wav", kind: "audio" },
  ]);
  assert.deepEqual(pieces.map(({ path, state }) => [path, state]).sort(), [["art/AI_bob.png", "new"], ["art/trader/fence.png", "good"]]);
  assert.deepEqual(look.projectPieces([]), []);
});

const shown = (...assets) => look.projectPieces(assets).map(({ path }) => path).sort();

test("pictures in different folders that share a file name are all shown", () => {
  assert.deepEqual(shown(image("art/trader/idle.png"), image("art/guard/idle.png")), ["art/guard/idle.png", "art/trader/idle.png"]);
  assert.deepEqual(shown(image("art/idle.png"), image("images/idle.png"), image("idle.png")), ["art/idle.png", "idle.png", "images/idle.png"]);
  assert.deepEqual(shown(image("AI_GENERATED/trader/idle.png"), image("AI_GENERATED/guard/idle.png")), ["AI_GENERATED/guard/idle.png", "AI_GENERATED/trader/idle.png"], "drafts too");
  assert.deepEqual(shown(image("art/trader/idle.png"), image("AI_GENERATED/guard/idle.png")), ["AI_GENERATED/guard/idle.png", "art/trader/idle.png"], "a draft of one never hides the finished other");
  assert.deepEqual(shown(image("art/trader/AI_gemini_2026-11-20_idle.png"), image("art/guard/AI_gemini_2026-11-20_idle.png")).length, 2);
});

test("real takes of one piece stay one picture", () => {
  assert.equal(shown(image("art/trader/idle.png"), image("art/trader/idle_v2.png")).length, 1, "same folder");
  assert.deepEqual(shown(image("art/trader/idle.png"), image("art/guard/idle.png"), image("AI_GENERATED/concept/trader/v2/idle_v2.png")),
    ["AI_GENERATED/concept/trader/v2/idle_v2.png", "art/guard/idle.png"], "a draft joins the piece from its own folder");
  assert.equal(shown(image("art/trader/idle.png"), image("AI_GENERATED/idle.png")).length, 1, "a draft with no folder of its own joins the only match");
  assert.equal(shown(image("art/pipeline/board/AI_blender_2026-11-20_board.hangar.png"), image("AI_GENERATED/pipeline_src/T3/delivery/AI_blender_2026-11-16_board.hangar.png")).length, 1, "a name that says what it is");
  const made = (path) => image(path, { source: "generated", path, unit: "cast" });
  assert.equal(shown(made("a/cast/r1/lamp.png"), made("a/cast/r2/lamp.png")).length, 1, "rounds of one job");
  assert.equal(shown(made("a/cast/r1/trader/idle.png"), made("a/cast/r1/guard/idle.png")).length, 2);
});

test("shelves put faces first and gather small kinds at the end", () => {
  const of = (kind, n) => Array.from({ length: n }, (_, i) => ({ kind, title: kind + i, path: kind + i }));
  const shelves = look.pieceShelves([...of("item", 9), ...of("trader", 5), ...of("fx", 2), ...of("image", 1)]);
  assert.deepEqual(shelves.map(({ name, pieces }) => [name, pieces.length]), [["Trader", 5], ["Item", 9], ["Other pictures", 3]]);
  assert.deepEqual(look.pieceShelves([]), []);
});

test("palettes are read from GIMP, hex and JSON files", () => {
  assert.deepEqual(look.parsePalette("GIMP Palette\nName: x\nColumns: 8\n#\n 17  13  11\toutline\n 42  37  30\tworld_00\n"),
    [{ name: "outline", hex: "#110d0b" }, { name: "world 00", hex: "#2a251e" }]);
  assert.deepEqual(look.parsePalette('["#110d0b","#2A251E","#110d0b"]').map(({ hex }) => hex), ["#110d0b", "#2a251e"]);
  assert.deepEqual(look.parsePalette("ff8800\n"), [{ name: "#ff8800", hex: "#ff8800" }]);
  assert.deepEqual(look.parsePalette("nothing here"), []);
});

test("art rules come from a rules section, as a table or a list, in plain text", () => {
  assert.deepEqual(look.parseArtRules("# Art\n## Ground rules\n| Rule | Detail |\n|---|---|\n| Format | PNG |\n| Lighting | One light: `top-left` (DQ-ART-1). |\n## Next\n- no"),
    [{ name: "Format", text: "PNG" }, { name: "Lighting", text: "One light: top-left." }]);
  assert.deepEqual(look.parseArtRules("## Rules\n1. **Faces:** read small\n2. No outlines"), [{ name: "Faces", text: "read small" }, { name: "", text: "No outlines" }]);
  assert.deepEqual(look.parseArtRules("# Art\nwords"), []);
  assert.deepEqual(look.looksFirst([{ name: "Format", text: "" }, { name: "Style", text: "" }]).map(({ name }) => name), ["Style", "Format"]);
});

test("the art spec and newest palette are picked, not plans that mention art", () => {
  assert.deepEqual(look.ruleFiles(["docs/PLAN_ART_SPEC.md", "docs/START.md", "docs/ART_PRODUCTION_GUIDE.md", "docs/ART_SPEC.md", "docs/lanes/x/ART_SPEC.md"]), ["docs/ART_SPEC.md", "docs/ART_PRODUCTION_GUIDE.md"]);
  assert.deepEqual(look.paletteFiles(["a/s_v2.palette.json", "a/s_v1.gpl", "b/s_v10.gpl", "a/make_palette.py"]), ["b/s_v10.gpl", "a/s_v1.gpl", "a/s_v2.palette.json"]);
});

test("a view-only window gets a plain sentence", () => {
  assert.match(look.plainArtError("read-only: this loopback request has no VibeSquad local token", ""), /^This window can only look/);
  assert.equal(look.plainArtError("", "Try again."), "Try again.");
  assert.equal(look.plainArtError("Disk is full", "x"), "Disk is full");
});

test("one unreadable file does not hide the project's other colours or rules", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  /** `files`: path -> text, or null when it cannot be read. */
  const read = (files, signal = new AbortController().signal) => {
    globalThis.fetch = async (url, init) => {
      init?.signal?.throwIfAborted();
      const query = new URL(url, "http://x").searchParams;
      if (!query.has("path")) return Response.json({ files: Object.keys(files) });
      const text = files[query.get("path")];
      return text === null ? Response.json({ error: "file too large" }, { status: 413 }) : new Response(text);
    };
    return look.readProjectLook("/p", signal);
  };
  const rules = "## Rules\n- One light\n- No outlines";
  const next = await read({ "a/v2.gpl": null, "a/v1.gpl": "1 2 3 ink", "docs/ART_SPEC.md": rules });
  assert.equal(next.colours.from, "a/v1.gpl", "the next colour file is used");
  assert.equal(next.rules.rules.length, 2);
  assert.equal(next.unread, undefined);
  const half = await read({ "a/v1.gpl": null, "docs/ART_SPEC.md": rules });
  assert.equal(half.colours, undefined);
  assert.equal(half.rules.rules.length, 2, "rules stay when the colours cannot be read");
  assert.deepEqual(half.unread, { colours: true }, "and the page can say so instead of 'none yet'");
  await assert.rejects(read({ "a/v1.gpl": null, "docs/ART_SPEC.md": null }), /too large/, "nothing readable is still a failure");
  assert.deepEqual(await read({}), { colours: undefined, rules: undefined });
  const gone = new AbortController();
  gone.abort();
  await assert.rejects(read({ "a/v1.gpl": "1 2 3" }, gone.signal));
});
