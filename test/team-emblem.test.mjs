import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { transformSync } from "rolldown/utils";

// pixel.tsx is TypeScript + JSX: transpile it once to a temp .mjs and import that.
const srcDir = resolve(import.meta.dirname, "..", "src");
const code = transformSync("pixel.tsx", readFileSync(join(srcDir, "pixel.tsx"), "utf8"), { lang: "tsx", jsx: { runtime: "classic" } }).code
  .replace('"../server/provider-registry.mjs"', JSON.stringify(new URL("../server/provider-registry.mjs", import.meta.url).href))
  .replace('"./cast"', '"./cast.mjs"')
  .replace('"./uiScale"', '"./uiScale.mjs"')
  .replace('"./useBotFace"', '"./useBotFace.mjs"')
  .replace('"./useRoleLooks"', '"./useRoleLooks.mjs"');
const dir = mkdtempSync(join(tmpdir(), "vs-team-emblem-"));
test.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} });
writeFileSync(join(dir, "pixel.mjs"), code);
writeFileSync(join(dir, "cast.mjs"), transformSync("cast.ts", readFileSync(join(srcDir, "cast.ts"), "utf8"), { lang: "ts" }).code);
// pixel.tsx also imports the React-hook modules uiScale, useBotFace and useRoleLooks; the pure helpers under test never call them, so stub them.
writeFileSync(join(dir, "uiScale.mjs"), "export const snapDeviceSize = (css) => ({ device: css, css });\nexport const useUiScale = () => 1;\n");
writeFileSync(join(dir, "useBotFace.mjs"), "export const useDpr = () => 1;\n");
writeFileSync(join(dir, "useRoleLooks.mjs"), "export const useRoleLookTick = () => 0;\n");
const { initials, inkFor } = await import(pathToFileURL(join(dir, "pixel.mjs")).href);

test("initials: one letter from the first part", () => {
  assert.equal(initials("Escape From Idle"), "E");
  assert.equal(initials("VibeSquad"), "V");
  assert.equal(initials("paseo-agent-board"), "P");
  assert.equal(initials("--foo"), "F");
  assert.equal(initials("Pillbille"), "P");
});

test("initials: empty or separator-only gives ?", () => {
  assert.equal(initials(""), "?");
  assert.equal(initials("  "), "?");
  assert.equal(initials(" - "), "?");
});

test("NeonEmblem is gone", () => {
  assert.ok(!/NeonEmblem|neon-emblem/.test(readFileSync(join(srcDir, "pixel.tsx"), "utf8")));
});

test("inkFor picks the higher-contrast text colour, incl. #rgb", () => {
  assert.equal(inkFor("#777"), "#fff"); // 4.49:1 vs white, 4.07:1 vs #080814
  assert.equal(inkFor("#fff"), "#080814");
  assert.equal(inkFor("#080814"), "#fff");
  assert.equal(inkFor("#e8a33d"), "#080814");
});
