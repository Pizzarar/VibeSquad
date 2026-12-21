import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { resolveStaticTarget } from "../server/relay-server.mjs";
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

test("UtilityIcon renders dark/light 16x16 img elements with srcSet, aria-hidden, and onError fallback", () => {
  const tsx = read("src/utilityIcons.tsx");
  assert.match(tsx, /aria-hidden="true"/);
  assert.match(tsx, /width=\{16\}/);
  assert.match(tsx, /height=\{16\}/);
  assert.match(tsx, /srcSet=\{`\$\{src\} 1x, \$\{src2x\} 2x`\}/);
  assert.match(tsx, /utility-icon-\$\{theme\}/);
  assert.match(tsx, /onError=/);
  assert.match(tsx, /removeAttribute\("srcset"\)/);
  assert.match(tsx, /img\.style\.display\s*=\s*"none"/);
});

test("blockCIconSrc resolves against configured base URL", () => {
  assert.equal(blockCIconSrc("attach", "dark", 1, "/desk/"), "/desk/ui/station-icons-c/attach-16-dark.png");
  assert.equal(blockCIconSrc("attach", "dark", 2, "/desk"), "/desk/ui/station-icons-c/attach-16-dark@2x.png");
  const logic = read("src/utilityIconsLogic.ts");
  assert.match(logic, /BASE_URL/);
});

test("relay resolveStaticTarget serves both 1x and 2x Block C icon filenames", () => {
  const STATIC = "/tmp/relay-static-test";
  for (const key of BLOCK_C_ICON_KEYS) {
    for (const theme of ["dark", "light"]) {
      const r1 = resolveStaticTarget(blockCIconSrc(key, theme, 1), STATIC);
      assert.equal(r1.file, join(STATIC, "ui", "station-icons-c", `${key}-16-${theme}.png`));
      const r2 = resolveStaticTarget(blockCIconSrc(key, theme, 2), STATIC);
      assert.equal(r2.file, join(STATIC, "ui", "station-icons-c", `${key}-16-${theme}@2x.png`));
    }
  }
  assert.equal(resolveStaticTarget("/ui/station-icons-c/@bad.png", STATIC).status, 404);
});

test("Normal-mode controls wire Block C UtilityIcon without touching Timeline or oneChat", () => {
  const bar = read("src/BoringComposerBar.tsx");
  for (const kind of ["attach", "secret", "guest", "park", "stop", "interrupt"]) {
    assert.match(bar, new RegExp(`<UtilityIcon kind="${kind}"`), `BoringComposerBar missing ${kind}`);
  }
  const header = read("src/BoringAgentHeader.tsx");
  assert.match(header, /<UtilityIcon kind="interrupt"/, "BoringAgentHeader missing interrupt");
  assert.doesNotMatch(header, /<UtilityIcon kind="(?:search-chats|copy)"/, "BoringAgentHeader menu rows should not render partial icons");
  const panel = read("src/BoringContextPanel.tsx");
  assert.doesNotMatch(panel, /<UtilityIcon/, "BoringContextPanel tabs should not render partial icons");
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
