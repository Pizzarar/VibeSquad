import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const tl = fs.readFileSync(new URL("../src/Timeline.tsx", import.meta.url), "utf8");
const css = fs.readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

test("Follow output stays sticky inside the scroller everywhere except the Shell v2 rail", () => {
  // inside .timeline for normal chats, after it only for compactOverlordChat (the rail)
  assert.match(tl, /\{!compactOverlordChat && jumpBottom\}\s*<\/div>\s*\{compactOverlordChat && jumpBottom\}/);
  assert.match(css, /\.tl-jump-bottom \{\s*position: sticky;\s*bottom: 8px;\s*align-self: center;/);
  assert.match(css, /\.tl-jump-bottom\.tl-jump-rail \{[^}]*position: relative;/);
});
