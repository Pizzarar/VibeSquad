// Writes public/ui/shell-v2/chrome.json (SPEC sec 3) and fails if a listed PNG is missing.
//   node art/ui/shell-v2/chrome/manifest.mjs
import { existsSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const out = fileURLToPath(new URL("../../../../public/ui/shell-v2/", import.meta.url));
const leaf = (file, twice) => {
  const entry = { file: `${file}.png`, ...(twice && { file2x: `${file}@2x.png` }) };
  for (const f of Object.values(entry)) if (!existsSync(out + f)) throw new Error(`missing ${f}`);
  return entry;
};
const pair = (stem, twice = true) => ({ dark: leaf(`${stem}-dark`, twice), light: leaf(`${stem}-light`, twice) });

const index = {
  version: 1,
  palettes: { dark: "art/palette/pc98-dark.gpl", light: "art/palette/pc98-light.gpl" },
  // Transparent base: the strip's own background colour is PANEL (neutral) or VIOLET (needs-you).
  titlebar: { tile: [4, 3], base: { neutral: "PANEL", needsYou: "VIOLET" }, ...pair("chrome-titlebar") },
  bevel: { size: [2, 1], order: ["hi", "lo"], ...pair("chrome-bevel") },
  // One loop is 4 shifts of 1 native px, so a repeat-x strip can also animate by moving the static tile 4px.
  pole: {
    tile: [8, 3], frames: 4, fps: 3, loopPx: 4,
    static: pair("chrome-pole"), anim: pair("chrome-pole-anim"),
    needsYou: { static: pair("chrome-pole-needs-you"), anim: pair("chrome-pole-needs-you-anim") },
  },
  stamps: ["promised", "held", "cross-checked"].map((id) => ({ id, size: [72, 20], ...pair(`stamp-${id}`, false) })),
  vignettes: ["door", "mall"].map((id) => ({ id, size: [80, 60], ...pair(`vignette-${id}`) })),
  statbar: { tile: [4, 4], track: pair("statbar-track"), fill: pair("statbar-fill"), fillWarm: pair("statbar-fill-warm") },
};
writeFileSync(`${out}chrome.json`, `${JSON.stringify(index, null, 2)}\n`);
