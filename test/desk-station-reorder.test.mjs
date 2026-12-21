import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { stationTabs } from "../src/stations/catalog.ts";
import {
  STATION_ORDER_STORAGE_KEY,
  clearStationOrder,
  moveLeft,
  moveRight,
  moveToIndex,
  readStationOrder,
  reconcileStationOrder,
  reset,
  writeStationOrder,
} from "../src/shellV2StationOrder.ts";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const DEFAULT_ORDER = stationTabs.map(tab => tab.id);
const screenshots = process.env.VS_TEST_STATION_REORDER_SHOTS;
if (screenshots) mkdirSync(screenshots, { recursive: true });

test("station order reconciles saved, duplicate, removed, and newly added catalog ids", () => {
  const live = ["try", "direction", "storybook", "timeline"];
  assert.deepEqual(reconcileStationOrder(["storybook", "removed", "try", "storybook", 42, "direction"], live),
    ["storybook", "try", "direction", "timeline"]);
  assert.deepEqual(reconcileStationOrder(null, live), live);
  assert.deepEqual(reconcileStationOrder({ order: ["try"] }, live), live);
  assert.deepEqual(reconcileStationOrder(["missing"], live), live);
  assert.deepEqual(reconcileStationOrder([], []), []);
  assert.deepEqual(reset(["try", "try", "timeline", ""]), ["try", "timeline"]);
});

test("move helpers cover both directions, arbitrary targets, boundaries, unknown ids, and immutable input", () => {
  const original = ["try", "direction", "storybook", "timeline"];
  assert.deepEqual(moveLeft(original, "direction"), ["direction", "try", "storybook", "timeline"]);
  assert.deepEqual(moveRight(original, "direction"), ["try", "storybook", "direction", "timeline"]);
  assert.deepEqual(moveToIndex(original, "try", 2), ["direction", "storybook", "try", "timeline"]);
  assert.deepEqual(moveToIndex(original, "timeline", 0), ["timeline", "try", "direction", "storybook"]);
  assert.deepEqual(moveLeft(original, "try"), original);
  assert.deepEqual(moveRight(original, "timeline"), original);
  assert.deepEqual(moveToIndex(original, "missing", 1), original);
  assert.deepEqual(moveToIndex(original, "try", 1.5), original);
  assert.deepEqual(original, ["try", "direction", "storybook", "timeline"]);
});

test("station order storage survives reads, resets, malformed JSON, and unavailable storage", () => {
  let value = JSON.stringify(["storybook", "removed", "try"]);
  const storage = {
    getItem: key => (key === STATION_ORDER_STORAGE_KEY ? value : null),
    setItem: (key, next) => { assert.equal(key, STATION_ORDER_STORAGE_KEY); value = next; },
    removeItem: key => { assert.equal(key, STATION_ORDER_STORAGE_KEY); value = null; },
  };
  const live = ["try", "direction", "storybook", "timeline"];
  assert.deepEqual(readStationOrder(live, storage), ["storybook", "try", "direction", "timeline"]);
  assert.equal(writeStationOrder(["timeline", "try"], storage), true);
  assert.equal(value, JSON.stringify(["timeline", "try"]));
  assert.deepEqual(readStationOrder(live, storage), ["timeline", "try", "direction", "storybook"]);
  assert.equal(clearStationOrder(storage), true);
  assert.equal(value, null);
  assert.deepEqual(readStationOrder(live, storage), live);

  value = "{bad json";
  assert.deepEqual(readStationOrder(live, storage), live);
  const throwing = {
    getItem: () => { throw new Error("denied"); },
    setItem: () => { throw new Error("denied"); },
    removeItem: () => { throw new Error("denied"); },
  };
  assert.deepEqual(readStationOrder(live, throwing), live);
  assert.equal(writeStationOrder(live, throwing), false);
  assert.equal(clearStationOrder(throwing), false);
  assert.deepEqual(readStationOrder(live, null), live);
  assert.equal(writeStationOrder(live, null), false);
  assert.equal(clearStationOrder(null), false);
});

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const initScript = theme => `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}));`;
const tabOrder = strip => strip.locator(":scope > .shell-v2-station-tab").evaluateAll(nodes => nodes.map(node => node.dataset.stationId));
const storedOrder = page => page.evaluate(key => JSON.parse(localStorage.getItem(key) || "null"), STATION_ORDER_STORAGE_KEY);

async function checkComfortableBar(page, theme) {
  const strip = page.getByTestId("shell-v2-station-strip");
  await strip.waitFor();
  await page.locator(`html[data-vibe="boring"][data-theme="${theme}"]`).waitFor();
  const barHeight = await page.locator(".shell-v2-station-bar").evaluate(node => node.getBoundingClientRect().height);
  assert.ok(barHeight >= 46 && barHeight <= 53, `52px station bar, got ${barHeight}`);
  const tabHeight = await strip.locator("#station-tab-try").evaluate(node => node.getBoundingClientRect().height);
  assert.ok(tabHeight >= 36, `comfortable station hit target, got ${tabHeight}`);
  assert.equal(await strip.locator(":scope > .shell-v2-station-tab").count(), DEFAULT_ORDER.length);
  const visibleIcon = strip.locator(`#station-tab-try .shell-v2-station-icon-${theme}`);
  const hiddenIcon = strip.locator(`#station-tab-try .shell-v2-station-icon-${theme === "dark" ? "light" : "dark"}`);
  assert.equal(await visibleIcon.isVisible(), true);
  assert.equal(await hiddenIcon.isVisible(), false);
  assert.match(await visibleIcon.getAttribute("src"), new RegExp(`try-${theme}-20\\.png$`));
  await page.waitForFunction(selector => document.querySelector(selector)?.naturalWidth === 20,
    `#station-tab-try .shell-v2-station-icon-${theme}`);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  return strip;
}

test("station tabs drag, arrow-reorder, persist, reset, and render Block A icons in dark and light", { timeout: 150_000, skip }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    for (const theme of ["dark", "light"]) {
      const { page, context } = await openPage({
        url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1",
        contextOptions: { viewport: { width: 2560, height: 1369 }, colorScheme: theme },
        initScript: initScript(theme),
        routeHandlers: [["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })]],
        defaultTimeout: 10_000,
      });
      const strip = await checkComfortableBar(page, theme);
      assert.deepEqual(await tabOrder(strip), DEFAULT_ORDER);

      // A plain click still selects a station; draggable tabs do not turn clicks into moves.
      await strip.locator("#station-tab-storybook").click();
      assert.equal(await strip.locator("#station-tab-storybook").getAttribute("aria-pressed"), "true");
      await strip.locator("#station-tab-try").click();
      assert.equal(await strip.locator("#station-tab-try").getAttribute("aria-pressed"), "true");
      if (screenshots) await page.screenshot({ path: join(screenshots, `stations-${theme}-normal-2560x1369.png`), animations: "disabled" });

      await page.getByRole("button", { name: "Reorder", exact: true }).click();
      assert.equal(await strip.getByRole("button", { name: "Move Direction queue left", exact: true }).isVisible(), true);
      assert.equal(await strip.getByRole("button", { name: "Move Try left", exact: true }).isDisabled(), true);
      assert.equal(await strip.getByRole("button", { name: "Move Squad right", exact: true }).isDisabled(), true);
      if (screenshots) await page.screenshot({ path: join(screenshots, `stations-${theme}-reorder-2560x1369.png`), animations: "disabled" });

      await strip.getByRole("button", { name: "Move Direction queue left", exact: true }).click();
      const arrowOrder = ["direction", "try", ...DEFAULT_ORDER.slice(2)];
      assert.deepEqual(await tabOrder(strip), arrowOrder);
      assert.deepEqual(await storedOrder(page), arrowOrder);
      assert.equal(await strip.locator("#station-tab-try").getAttribute("aria-pressed"), "true", "moving a tab does not switch stations");
      await page.getByRole("button", { name: "Done", exact: true }).click();
      await page.reload();
      await strip.waitFor();
      assert.deepEqual(await tabOrder(strip), arrowOrder, "arrow order survives reload");

      await page.getByRole("button", { name: "Reorder", exact: true }).click();
      await page.getByRole("button", { name: "Reset station order", exact: true }).click();
      assert.deepEqual(await tabOrder(strip), DEFAULT_ORDER);
      assert.equal(await storedOrder(page), null);
      await page.getByRole("button", { name: "Done", exact: true }).click();

      await strip.locator("#station-tab-storybook").dragTo(strip.locator("#station-tab-try"));
      const dragOrder = ["storybook", ...DEFAULT_ORDER.filter(id => id !== "storybook")];
      await page.waitForFunction(expected => document.querySelector(".shell-v2-station-tab")?.dataset.stationId === expected, dragOrder[0]);
      assert.deepEqual(await tabOrder(strip), dragOrder);
      assert.deepEqual(await storedOrder(page), dragOrder);
      await page.reload();
      await strip.waitFor();
      assert.deepEqual(await tabOrder(strip), dragOrder, "drag order survives reload");

      await page.getByRole("button", { name: "Reorder", exact: true }).click();
      await page.getByRole("button", { name: "Reset station order", exact: true }).click();
      await page.getByRole("button", { name: "Done", exact: true }).click();
      assert.deepEqual(await tabOrder(strip), DEFAULT_ORDER);
      await context.close();
    }
  });
});

test("1440px station bar fits the Timeline catalog and Reorder", { timeout: 75_000, skip }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1",
      contextOptions: { viewport: { width: 1440, height: 1080 }, colorScheme: "dark" },
      initScript: initScript("dark"),
      routeHandlers: [["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })]],
      defaultTimeout: 10_000,
    });
    const strip = page.getByTestId("shell-v2-station-strip");
    await strip.waitFor();
    await page.getByRole("button", { name: "Reorder", exact: true }).waitFor();
    await page.evaluate(() => document.fonts.ready);
    assert.deepEqual(await tabOrder(strip), DEFAULT_ORDER);

    const { headroom, overflow } = await strip.evaluate(node => {
      const bounds = node.getBoundingClientRect();
      const tabs = [...node.children].map(tab => tab.getBoundingClientRect());
      const right = Math.max(...tabs.map(tab => tab.right));
      return {
        headroom: bounds.right - right - parseFloat(getComputedStyle(node).paddingRight),
        overflow: node.scrollWidth - node.clientWidth,
      };
    });
    t.diagnostic(`1440px: ${DEFAULT_ORDER.length} tabs, ${headroom.toFixed(1)}px headroom, ${overflow}px overflow`);
    assert.ok(overflow <= 0, `1440px: station strip overflows by ${overflow}px`);
    const requiredHeadroom = DEFAULT_ORDER.includes("timeline") ? 0 : 110;
    assert.ok(headroom >= requiredHeadroom,
      `1440px: expected at least ${requiredHeadroom}px headroom, got ${headroom.toFixed(1)}px`);
  });
});

test("compact station disclosure supports reorder controls, Reset, keyboard focus, and ordinary selection", { timeout: 75_000, skip }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1",
      contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
      initScript: initScript("dark"),
      routeHandlers: [["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })]],
      defaultTimeout: 10_000,
    });
    const details = page.locator("details.shell-v2-cockpit-stations");
    await details.locator("summary").click();
    const strip = page.getByTestId("shell-v2-station-strip");
    await strip.waitFor();
    const selectedBefore = await strip.locator(":scope > .shell-v2-station-tab > button[aria-pressed=true]").getAttribute("id");
    await details.getByRole("button", { name: "Reorder", exact: true }).click();
    await strip.getByRole("button", { name: "Move Direction queue left", exact: true }).click();
    assert.equal((await tabOrder(strip))[0], "direction");
    assert.equal(await details.evaluate(node => node.open), true);
    assert.equal(await strip.locator(":scope > .shell-v2-station-tab > button[aria-pressed=true]").getAttribute("id"), selectedBefore,
      "moving a compact tab does not switch stations");
    await details.getByRole("button", { name: "Reset station order", exact: true }).click();
    assert.deepEqual(await tabOrder(strip), DEFAULT_ORDER);
    await details.getByRole("button", { name: "Done", exact: true }).click();

    await strip.locator("#station-tab-try").focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await strip.locator("#station-tab-direction").evaluate(node => document.activeElement === node), true);
    await strip.locator("#station-tab-try").click();
    assert.equal(await details.evaluate(node => node.open), false);
    assert.equal(await strip.locator("#station-tab-try").getAttribute("aria-pressed"), "true");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
});
