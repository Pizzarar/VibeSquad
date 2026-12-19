import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";
import { CHEAP_POOL_FIXTURE } from "./fixtures/cheap-pool-fixture.mjs";

const dir = mkdtempSync(join(tmpdir(), "vs-usa127-"));
after(() => rmSync(dir, { recursive: true, force: true }));
globalThis.__vibe = "boring";
writeFileSync(join(dir, "prefs.mjs"), `export const usePref = () => [globalThis.__vibe, () => {}];`);
const helpers = pathToFileURL(resolve(import.meta.dirname, "..", "src", "usageHelpers.ts")).href;
const code = transformSync("CheapPoolSection.tsx", readFileSync(resolve(import.meta.dirname, "..", "src", "CheapPoolSection.tsx"), "utf8"), { lang: "tsx", jsx: { runtime: "classic" } })
  .code.replace(/^/, `import React from ${JSON.stringify(import.meta.resolve("react"))};\n`)
  .replace(/from "react"/, `from ${JSON.stringify(import.meta.resolve("react"))}`)
  .replace('from "./prefs"', 'from "./prefs.mjs"').replace('from "./usageHelpers"', `from ${JSON.stringify(helpers)}`);
writeFileSync(join(dir, "C.mjs"), code);
const { CheapPoolSection } = await import(pathToFileURL(join(dir, "C.mjs")).href);
const render = (cp = CHEAP_POOL_FIXTURE) => renderToStaticMarkup(React.createElement(CheapPoolSection, { cp }));
const store = (v) => { globalThis.localStorage = { getItem: (k) => (k === "vs.usage.open.cheap-pool" ? v : null), setItem() {} }; };

test("Normal-mode gate: only 'boring' renders; no data renders nothing", () => {
  store(null);
  globalThis.__vibe = "fun"; assert.equal(render(), "");
  globalThis.__vibe = "boring"; assert.equal(render(null), "");
  assert.match(render(), /data-testid="usage-cheap-pool"/);
});
test("collapsed by default, open when vs.usage.open.cheap-pool=1", () => {
  store(null); assert.doesNotMatch(render(), /<details[^>]* open/);
  store("1"); assert.match(render(), /<details[^>]* open/);
  store("0"); assert.doesNotMatch(render(), /<details[^>]* open/);
});
test("API-equivalent label, gaps distinct from partial, em dash for null", () => {
  store("1"); const h = render();
  assert.match(h, /API-equivalent/);
  assert.match(h, /data-testid="usage-cheap-pool-gaps"[^>]*>2 days missing pool split/);
  assert.equal((h.match(/usage-cheap-pool-partial/g) ?? []).length, 1);
  assert.equal((h.match(/usage-cheap-pool-row"/g) ?? []).length, 4);
  assert.match(h, /\(small sample\)/);
  assert.match(h, /opencode-go weekly 42%/);
  assert.match(h, /data-week="2026-W47"[^>]*><th[^>]*>2026-W47<\/th><td class="num">—<\/td><td class="num">—<\/td>/);
});
