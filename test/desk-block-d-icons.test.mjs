import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
  BLOCK_B_ICON_KEYS,
  BLOCK_D_ICON_KEYS,
  STATION_ICON_KEYS,
  blockBIconSrc,
  blockDIconSrc,
  stationIconSrc,
  utilityIconSrc,
} from "../src/utilityIconsLogic.ts";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const count = (source, pattern) => [...source.matchAll(pattern)].length;

const packs = [
  {
    dir: "station-icons",
    keys: STATION_ICON_KEYS,
    src: stationIconSrc,
    entry: (json, key, theme) => json[key]?.["16"]?.[theme],
  },
  {
    dir: "station-icons-b",
    keys: BLOCK_B_ICON_KEYS,
    src: blockBIconSrc,
    entry: (json, key, theme) => json[key]?.[theme]?.["16"],
  },
  {
    dir: "station-icons-d",
    keys: BLOCK_D_ICON_KEYS,
    src: blockDIconSrc,
    entry: (json, key, theme) => json[key]?.[theme]?.["16"],
  },
];

test("station, Block B and Block D key manifests map to existing dark/light 1x and 2x PNGs", () => {
  for (const pack of packs) {
    const json = JSON.parse(read(`public/ui/${pack.dir}/keys.json`));
    assert.deepEqual([...pack.keys], Object.keys(json), `${pack.dir} keys`);
    for (const key of pack.keys) {
      for (const theme of ["dark", "light"]) {
        const entry = pack.entry(json, key, theme);
        assert.ok(entry, `Missing 16px ${theme} entry for ${pack.dir}/${key}`);
        for (const file of [entry.file, entry.file2x]) {
          assert.ok(existsSync(new URL(`../public/ui/${pack.dir}/${file}`, import.meta.url)), `Missing ${pack.dir}/${file}`);
        }
        assert.equal(pack.src(key, theme, 1), `/ui/${pack.dir}/${entry.file}`);
        assert.equal(pack.src(key, theme, 2), `/ui/${pack.dir}/${entry.file2x}`);
        if (!(pack.dir === "station-icons-b" && key === "stop")) {
          assert.equal(utilityIconSrc(key, theme, 1), `/ui/${pack.dir}/${entry.file}`);
        }
      }
    }
  }
});

test("utilityIconSrc resolves all packs against BASE_URL-style bases and rejects unknown keys", () => {
  assert.equal(utilityIconSrc("home", "dark", 1, "/desk"), "/desk/ui/station-icons/home-dark-16.png");
  assert.equal(utilityIconSrc("new-project", "light", 2, "/desk/"), "/desk/ui/station-icons-b/new-project-16-light@2x.png");
  assert.equal(utilityIconSrc("warn", "dark", 1, "/desk"), "/desk/ui/station-icons-d/warn-16-dark.png");
  assert.equal(utilityIconSrc("copy", "light", 1, "/desk/"), "/desk/ui/station-icons-c/copy-16-light.png");
  assert.throws(() => utilityIconSrc("not-an-icon", "dark", 1), /Unknown utility icon: not-an-icon/);
});

test("Block D and remaining station icons replace Normal-mode text glyphs at their controls", () => {
  const expected = new Map([
    ["src/BoringStationBar.tsx", { home: 1, decide: 1, try: 1, conference: 1, search: 1, projects: 1, more: 1 }],
    ["src/BoringAde.tsx", { "search-chats": 1, split: 2 }],
    ["src/BoringAgentHeader.tsx", { "thumb-up": 1, warn: 1 }],
    ["src/ShellV2BuildTimelineStrip.tsx", {}], // the build-gates bar (its warn icon) was cut
    ["src/Timeline.tsx", { copy: 1, compact: 1, file: 2, park: 2, subagent: 1 }],
    ["src/BoringInbox.tsx", { "needs-you": 1 }],
    ["src/ShellV2PromiseTrack.tsx", { "promise-track": 0 }], // the Promise track column (its heading icon) was removed 12-22
    ["src/BoringHome.tsx", { "new-project": 1 }],
    ["src/ShellV2ProjectRail.tsx", { "new-project": 1 }],
  ]);
  for (const [file, kinds] of expected) {
    const source = read(file);
    for (const [kind, occurrences] of Object.entries(kinds)) {
      assert.equal(count(source, new RegExp(`<UtilityIcon kind="${kind}"`, "g")), occurrences, `${file}: ${kind}`);
    }
  }
  assert.match(read("src/ShellV2BuildTimelineStrip.tsx"), /<BuildStationIcon kind="broken-link"/);
  // the cockpit grid no longer renders a needs-you BuildStationIcon (build-gates bar cut)
});

test("Timeline keeps legacy glyphs outside Normal mode while using UtilityIcon in Normal mode", () => {
  const source = read("src/Timeline.tsx");
  for (const kind of ["copy", "compact", "file", "park", "subagent"]) {
    assert.match(source, new RegExp(`boring \\? <UtilityIcon kind="${kind}"`), `${kind} is not Normal-mode conditional`);
  }
  for (const glyph of ["📋", "✂", "📄", "📥", "◈"]) assert.ok(source.includes(glyph), `Missing legacy fallback ${glyph}`);
});

test("Normal-mode utility and station images explicitly disable global pixelation", () => {
  const css = read("src/boring.css");
  const utilityRule = css.match(/html\[data-vibe="boring"\] \.utility-icon-img\s*\{([^}]*)\}/);
  assert.ok(utilityRule, "Missing scoped .utility-icon-img rule");
  assert.match(utilityRule[1], /image-rendering:\s*auto;/);

  const stationRule = css.match(/html\[data-vibe="boring"\] \.shell-v2-station-art > img,\s*html\[data-vibe="boring"\] \.shell-v2-build-station-icon img\s*\{([^}]*)\}/);
  assert.ok(stationRule, "Missing scoped station icon image rule");
  assert.match(stationRule[1], /image-rendering:\s*auto;/);
});
