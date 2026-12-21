import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { BLOCK_C_ICON_KEYS, blockCIconSrc } from "../src/utilityIconsLogic.ts";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

test("every key in public/ui/station-icons-c/keys.json maps to existing dark/light 1x and 2x PNGs", () => {
  const keysJson = JSON.parse(read("public/ui/station-icons-c/keys.json"));
  const keys = Object.keys(keysJson);
  assert.deepEqual([...BLOCK_C_ICON_KEYS], keys);

  for (const key of keys) {
    for (const theme of ["dark", "light"]) {
      const entry = keysJson[key]?.[theme]?.["16"];
      assert.ok(entry, `Missing 16px ${theme} entry for ${key}`);
      const rel1x = `public/ui/station-icons-c/${entry.file}`;
      const rel2x = `public/ui/station-icons-c/${entry.file2x}`;
      assert.ok(existsSync(new URL(`../${rel1x}`, import.meta.url)), `Missing file ${rel1x}`);
      assert.ok(existsSync(new URL(`../${rel2x}`, import.meta.url)), `Missing file ${rel2x}`);
      assert.equal(blockCIconSrc(key, theme, 1), `/ui/station-icons-c/${entry.file}`);
      assert.equal(blockCIconSrc(key, theme, 2), `/ui/station-icons-c/${entry.file2x}`);
    }
  }
});

test("UtilityIcon renders dark/light 16x16 img elements with srcSet and aria-hidden", () => {
  const tsx = read("src/utilityIcons.tsx");
  assert.match(tsx, /aria-hidden="true"/);
  assert.match(tsx, /width=\{16\}/);
  assert.match(tsx, /height=\{16\}/);
  assert.match(tsx, /srcSet=\{`\$\{src\} 1x, \$\{src2x\} 2x`\}/);
  assert.match(tsx, /utility-icon-\$\{theme\}/);
});

test("Normal-mode controls wire Block C UtilityIcon without touching Timeline or oneChat", () => {
  const bar = read("src/BoringComposerBar.tsx");
  for (const kind of ["attach", "secret", "guest", "park", "stop", "interrupt"]) {
    assert.match(bar, new RegExp(`<UtilityIcon kind="${kind}"`), `BoringComposerBar missing ${kind}`);
  }
  const header = read("src/BoringAgentHeader.tsx");
  for (const kind of ["interrupt", "search-chats", "copy"]) {
    assert.match(header, new RegExp(`<UtilityIcon kind="${kind}"`), `BoringAgentHeader missing ${kind}`);
  }
  const panel = read("src/BoringContextPanel.tsx");
  for (const kind of ["plan", "file"]) {
    assert.match(panel, new RegExp(`<UtilityIcon kind="${kind}"`), `BoringContextPanel missing ${kind}`);
  }
  const ade = read("src/BoringAde.tsx");
  assert.match(ade, /<UtilityIcon kind="search-chats"/);
});

test("Block C utility-icon CSS rules are scoped to Normal mode and placed before phone-action rules", () => {
  const css = read("src/boring.css");
  const phoneIdx = css.indexOf("/* Phone Decide confirmation");
  const blockCIdx = css.indexOf("/* Block C utility icons");
  assert.ok(blockCIdx !== -1, "Missing Block C utility icons CSS block");
  assert.ok(phoneIdx !== -1 && blockCIdx < phoneIdx, "Block C CSS must appear before .phone-action- rules");
  const blockCSection = css.slice(blockCIdx, phoneIdx);
  for (const match of blockCSection.matchAll(/^([^\s/*}][^{]*)\{/gm)) {
    for (const sel of match[1].split(",")) {
      assert.match(sel.trim(), /^html\[data-vibe="boring"\]/, `Unscoped selector: ${sel.trim()}`);
    }
  }
});
