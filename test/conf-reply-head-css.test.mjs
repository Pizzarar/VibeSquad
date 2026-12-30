import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const css = readFileSync(new URL("../src/ConferenceRoom.css", import.meta.url), "utf8");

test("narrow conference reply headers can wrap without :has()", () => {
  const narrow = css.match(/@media \(max-width: 680px\) \{([\s\S]*?)^\}/m)?.[1] ?? "";
  assert.match(narrow, /@supports not selector\(:has\(\*\)\) \{\s*\.conference \.conf-reply-head \{ flex-wrap: wrap; \}/);
});
