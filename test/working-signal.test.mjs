import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { workingSignalState, runningCopy } from "../src/workingSignal.ts";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

test("working signal: running -> on and animated", () => {
  const s = workingSignalState(3, false);
  assert.deepEqual([s.on, s.motion, s.running, s.label], [true, "animated", 3, "3 running"]);
});
test("working signal: none (0, null, NaN, negative) -> off", () => {
  for (const v of [0, null, undefined, NaN, -2]) assert.deepEqual(workingSignalState(v, false), { on: false, motion: "off", running: 0, label: "Idle" });
});
test("working signal: reduced motion -> still labelled Running, off stays off", () => {
  const s = workingSignalState(2, true);
  assert.deepEqual([s.on, s.motion, s.label], [true, "still", "Running"]);
  assert.equal(workingSignalState(0, true).motion, "off");
});
test("runningCopy never says zero while agents run", () => {
  assert.equal(runningCopy(0, 2), "2 building");
  assert.equal(runningCopy(3, 1), "3 building");
  assert.equal(runningCopy(0, 0), "0 building · lanes idle");
});

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const OUT = join(homedir(), ".vibesquad/scratch/VibeSquad/desk-redesign-mock/signal");

test("three placements animate with running agents, go still under reduced motion", { timeout: 120_000, skip }, async t => {
  mkdirSync(OUT, { recursive: true });
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    for (const theme of ["dark", "light"]) {
      const { page } = await openPage({
        url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1&agent=station%3Atimeline",
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: theme },
        initScript: `localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.timeline.view.v1","waves");localStorage.setItem("vs.theme","${theme}")`,
        defaultTimeout: 10_000,
      });
      await page.getByTestId("shell-v2-timeline").waitFor();
      const rail = page.getByTestId("rail-working-signal").first();
      const header = page.getByTestId("header-working-signal").first();
      const row = page.getByTestId("row-working-signal").first();
      await rail.waitFor(); await header.waitFor(); await row.waitFor();
      for (const el of [rail, header, row]) assert.equal(await el.getAttribute("data-motion"), "animated");
      assert.notEqual(await rail.locator("> i").evaluate(e => getComputedStyle(e).animationName), "none");
      await page.screenshot({ path: join(OUT, `signal-1440-${theme}.png`) });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.waitForFunction(() => document.querySelector('[data-testid="header-working-signal"]')?.getAttribute("data-motion") === "still");
      for (const el of [rail, header, row]) {
        assert.equal(await el.getAttribute("data-motion"), "still");
        assert.equal(await el.locator("> i").evaluate(e => getComputedStyle(e).animationName), "none");
      }
      assert.match(await header.textContent(), /Running/);
      await page.screenshot({ path: join(OUT, `signal-1440-${theme}-reduced.png`) });
    }
  });
});
