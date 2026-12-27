import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// Mock-polish of the Timeline board: tiles on one row with no ellipsis, one dot per running row (none at the lane header),
// and the board filling the viewport height.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const work = [
  { workId: "timeline", state: "active", waveNumber: 3, nextAction: "Timeline page", lane: "shell", dispatch: { attempts: [{ agentId: "worker-1", profile: "Implement" }] } },
  { workId: "links", state: "queued", waveNumber: 4, nextAction: "Dependency links", lane: "track", dependencies: ["timeline"] },
].map(i => ({ project: "vibesquad", ...i }));
const routes = [
  ["**/api/teams", r => r.fulfill({ json: TEAMS_REGISTRY })],
  ["**/__vibesquad/scheduler/status", r => r.fulfill({ json: { projects: { vibesquad: { waveNumber: 3 } }, work } })],
  ["**/__vibesquad/proposals/find?*", r => r.fulfill({ json: { ok: true, items: [] } })],
  ["**/__vibesquad/inbox?teamId=vibesquad", r => r.fulfill({ json: { ok: true, cards: [] } })],
  ["**/__vibesquad/inbox", r => r.fulfill({ json: { ok: true, cards: [] } })],
];

async function board(openPage, baseUrl, width, height, theme = "dark") {
  const { page, context } = await openPage({
    url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1&agent=station%3Atimeline",
    contextOptions: { viewport: { width, height }, colorScheme: theme },
    initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.timeline.view.v2","board");localStorage.setItem("vs.timeline.promiseView.v2","board");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"${theme}"}));`,
    routeHandlers: routes, defaultTimeout: 10000 });
  await page.locator(".tb-tile").first().waitFor();
  return { page, context };
}

test("1440: the tiles sit on one row, show every word (no ellipsis) and the toggle is inside the board", { skip }, async () => {
  await withBrowserSession({ chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page, context } = await board(openPage, baseUrl, 1440, 900);
    const r = await page.evaluate(() => {
      const tiles = [...document.querySelectorAll(".tb-tile")];
      const tops = tiles.map(t => Math.round(t.getBoundingClientRect().top));
      const clipped = [...document.querySelectorAll(".tb-tile, .tb-tile *")].filter(e => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== "inline").map(e => e.className || e.tagName);
      const ellipsis = [...document.querySelectorAll(".tb-tile, .tb-tile *")].filter(e => getComputedStyle(e).textOverflow === "ellipsis").length;
      const board = document.querySelector(".tb").getBoundingClientRect(), tog = document.querySelector(".tb-viewtoggle").getBoundingClientRect();
      return { n: tiles.length, rows: new Set(tops.map(t => Math.floor(t / 20))).size, clipped, ellipsis, toggleInside: tog.right <= board.right + 1 };
    });
    assert.equal(r.n, 3);
    assert.equal(r.rows, 1);
    assert.deepEqual(r.clipped, []);
    assert.equal(r.ellipsis, 0);
    assert.ok(r.toggleInside, "Board/Waves toggle is cut off");
    await context.close();
  });
});

test("one working dot per running row, none at the lane header", { skip }, async () => {
  await withBrowserSession({ chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page, context } = await board(openPage, baseUrl, 1440, 900);
    const r = await page.evaluate(() => ({
      header: document.querySelectorAll(".tb-name .vs-working-signal").length,
      rows: [...document.querySelectorAll('.tb-it[data-kind="run"], .tb-it[data-kind="rev"]')].map(b => b.querySelectorAll(".vs-working-signal").length),
      other: document.querySelectorAll('.tb-it:not([data-kind="run"]):not([data-kind="rev"]) .vs-working-signal').length,
      nestedStatus: document.querySelectorAll('button [role="status"]').length,
    }));
    assert.equal(r.header, 0);
    assert.ok(r.rows.length > 0);
    assert.ok(r.rows.every(n => n === 1), JSON.stringify(r.rows));
    assert.equal(r.other, 0);
    assert.equal(r.nestedStatus, 0, "no role=status nested inside a <button>");
    await context.close();
  });
});

test("2560x1440: the board lanes reach the bottom of the board area", { skip }, async () => {
  await withBrowserSession({ chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page, context } = await board(openPage, baseUrl, 2560, 1440);
    const r = await page.evaluate(() => {
      const main = document.querySelector(".tb-main").getBoundingClientRect(), lanes = document.querySelector(".tb-lanes").getBoundingClientRect();
      return { gap: main.bottom - lanes.bottom, bottom: lanes.bottom, vh: innerHeight, radius: [...document.querySelectorAll(".tb-lane")].map(l => getComputedStyle(l).borderTopLeftRadius), pills: [...document.querySelectorAll('.tb-it[data-kind="run"]')].map(l => getComputedStyle(l).borderTopLeftRadius) };
    });
    assert.ok(r.gap <= 4, `lanes stop ${r.gap}px above the board bottom`);
    assert.ok(r.radius.length > 0 && r.radius.every(v => v === "4px"), `lane cards keep their 4px rounded corners at 2560: ${r.radius}`);
    assert.ok(r.pills.length > 0 && r.pills.every(v => v === "14px"), `running chips keep their 14px pill radius: ${r.pills}`);
    assert.ok(r.bottom > r.vh * 0.9, `lanes end at ${r.bottom} of ${r.vh}`);
    await context.close();
  });
});

test("chip styling is source-level: rounded active pills, teal tokens, light overrides", () => {
  const css = readFileSync(new URL("../src/timelineBoardView.css", import.meta.url), "utf8");
  const tlCss = readFileSync(new URL("../src/shellV2Timeline.css", import.meta.url), "utf8");
  assert.match(css, /\.tb-it\[data-kind="run"\][^{]*\{[^}]*border-radius: 14px/);
  assert.match(css, /html\[data-vibe="boring"\] \.tb-it\[data-kind="run"\][^{]*\{[^}]*border-radius: 14px/);
  assert.match(css, /\.tb-it\[data-kind="run"\][^{]*\{[^}]*border: 1\.5px solid var\(--tl-teal-line\)/);
  assert.doesNotMatch(css, /--tb-teal/);
  assert.match(tlCss, /\.shell-v2-timeline \{[^}]*--tl-teal:/);
  assert.match(tlCss, /\.light \.shell-v2-timeline \{[^}]*--tl-teal:/);
  assert.doesNotMatch(css, /\.tb-tile i \{[^}]*text-overflow: ellipsis/);
});
