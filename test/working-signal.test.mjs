import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { workingSignalState, runningCopy, agentsCopy, liveRunning } from "../src/workingSignal.ts";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

test("working signal: running -> on and animated", () => {
  const s = workingSignalState(3, false);
  assert.deepEqual([s.on, s.motion, s.running, s.label], [true, "animated", 3, "3 running"]);
});
test("working signal: none (0, null, NaN, negative) -> off", () => {
  for (const v of [0, null, undefined, NaN, -2]) assert.deepEqual(workingSignalState(v, false), { on: false, motion: "off", running: 0, label: "Idle", offline: false });
});
test("working signal: reduced motion -> still labelled Running, off stays off", () => {
  const s = workingSignalState(2, true);
  assert.deepEqual([s.on, s.motion, s.label], [true, "still", "Running"]);
  assert.equal(workingSignalState(0, true).motion, "off");
});
test("H1: a disconnected or unknown runner never pulses, even with a cached running count", () => {
  for (const link of ["down", "unknown"]) {
    const s = workingSignalState(5, false, link);
    assert.deepEqual([s.on, s.motion, s.running], [false, "off", 0], link);
    assert.equal(liveRunning(5, link), 0);
  }
  assert.equal(workingSignalState(5, false, "down").offline, true);
  assert.equal(workingSignalState(5, false, "down").label, "Runner offline");
  assert.equal(workingSignalState(0, false, "down").offline, false);
  assert.equal(workingSignalState(5, false, "up").on, true);
  assert.equal(liveRunning(5, "up"), 5);
});
test("M2: one labelled count; lanes and agents are never mixed", () => {
  assert.equal(runningCopy(10, 14), "14 running · 10 lanes building");
  assert.equal(runningCopy(0, 2), "2 running");
  assert.equal(runningCopy(1, 0), "1 lane building");
  assert.equal(runningCopy(0, 0), "0 building · lanes idle");
});
test("M1: Timeline copy never says zero agents building while a lead or Buddy runs", () => {
  assert.equal(agentsCopy(0, 2), "2 working · nothing building");
  assert.equal(agentsCopy(3, 2), "3 agents building");
  assert.equal(agentsCopy(1, 0), "1 agent building");
  assert.equal(agentsCopy(0, 0), "0 agents building · quiet");
});
test("M3: light label colour is at least 4.5:1 on white and on the rail", () => {
  const css = readFileSync(new URL("../src/workingSignal.css", import.meta.url), "utf8");
  const lum = h => { const c = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255).map(x => x <= .03928 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4); return .2126 * c[0] + .7152 * c[1] + .0722 * c[2]; };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + .05) / (y + .05); };
  for (const sel of [/\.light \.vs-working-signal \{ --ws: (#[0-9a-f]{6})/, /\.light \.vs-working-offline \{ --ws: (#[0-9a-f]{6})/]) {
    const fg = css.match(sel)[1];
    assert.ok(ratio(fg, "#ffffff") >= 4.5, fg); assert.ok(ratio(fg, "#e4e1f1") >= 4.5, fg);
  }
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
