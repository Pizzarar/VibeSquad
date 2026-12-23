// Desk184: the Needs-you caption next to the Timeline tiles, rendered from the real FeatureTimelineView.tsx (imports stubbed).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

const root = resolve(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "vs-fx-caption-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const src = readFileSync(join(root, "src", "FeatureTimelineView.tsx"), "utf8");
const code = transformSync("FeatureTimelineView.tsx", src, { lang: "tsx", jsx: { runtime: "classic" } }).code
  .replace(/^import \{([^}]*)\} from "react";$/m, (_, names) => `const {${names.replace(/\btype \w+,?/g, "")}} = React;`)
  .replace(/^import \{([^}]*)\} from "\.\/[^"]+";$/gm, (_, names) => `const {${names.replace(/\btype \w+,?/g, "")}} = new Proxy({}, { get: () => () => null });`)
  .replace(/^import type .*$/gm, "");
writeFileSync(join(dir, "FeatureTimelineView.mjs"), `import React from ${JSON.stringify(import.meta.resolve("react"))};\n` + code);
const { NeedsCaption } = await import(pathToFileURL(join(dir, "FeatureTimelineView.mjs")).href);
const caption = (features, openAsks) => renderToStaticMarkup(React.createElement(NeedsCaption, { features, openAsks })).replace(/<button[\s\S]*$/, "").replace(/<[^>]+>/g, "");

test("caption: with no feature waiting, the other open asks read 'none tied to a feature' (not 'a running feature')", () => {
  assert.equal(caption(0, 3), "Features only. 3 open asks in all wait in Needs you, none tied to a feature.");
  assert.equal(caption(0, 1), "Features only. 1 open ask in all waits in Needs you, none tied to a feature.");
  assert.doesNotMatch(caption(0, 3), /running/);
});

test("caption: a feature waiting drops the clause; zero and unknown asks keep their own words", () => {
  assert.equal(caption(2, 5), "Features only. 5 open asks in all wait in Needs you.");
  assert.equal(caption(0, 0), "Features only. No other ask is open.");
  assert.equal(caption(null, null), "Features only. Other open asks are in Needs you.");
  assert.equal(caption(0, 1234), "Features only. 1,234 open asks in all wait in Needs you, none tied to a feature.");
});
