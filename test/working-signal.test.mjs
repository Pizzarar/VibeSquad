import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { transformSync } from "rolldown/utils";
import { workingSignalState, runningCopy, agentsCopy, liveRunning, lastKnownCopy } from "../src/workingSignal.ts";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

test("working signal: running -> on and animated", () => {
  const s = workingSignalState(3, false);
  assert.deepEqual([s.on, s.motion, s.running, s.label], [true, "animated", 3, "3 agents running"]);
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
  assert.equal(runningCopy(10, 14), "14 agents running · 10 lanes building");
  assert.equal(runningCopy(0, 2), "2 agents running");
  assert.equal(runningCopy(0, 1), "1 agent running");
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

async function loadStrip() {
  const url = c => `data:text/javascript,${encodeURIComponent(c)}`;
  const { code } = transformSync("s.tsx", readFileSync(new URL("../src/ShellV2BuildTimelineStrip.tsx", import.meta.url), "utf8"), { lang: "tsx", jsx: { runtime: "automatic" } });
  const imports = {
    react: import.meta.resolve("react"), "react/jsx-runtime": import.meta.resolve("react/jsx-runtime"),
    "./attentionItems": url("export const isCountedAttention = () => true;"),
    "./BoringInbox": url("export const needsYouReason = () => '', needsYouRows = () => [];"),
    "./BoringDecisionDesk": url("export const useOpenDecisions = () => [];"),
    "./shellV2RightStackLogic": url("export const rightStackDecisions = () => [], RIGHT_STACK_DECISION_LIMIT = 3;"),
    "./shellV2CockpitNeeds": url("export const railRowId = id => id, revealRailNeedsYou = () => {};"),
    "./teams": url("export const countsAsNeedsYou = m => !!m.attention, isHiddenLane = () => false;"),
    "./ui": url("export const derived = () => ({ views: [] }), subscribeTree = () => () => {};"),
    "./workingSignal": new URL("../src/workingSignal.ts", import.meta.url).href,
    "./WorkingSignal": url("export const useRunnerLink = () => 'up';"),
    "./utilityIcons": url("export const UtilityIcon = () => null;"),
  };
  const rewritten = code.replace(/from "([^"]+)"/g, (_m, id) => `from ${JSON.stringify(imports[id] ?? import.meta.resolve(id))}`);
  return import(url(rewritten));
}
test("M2: runner offline -> Build flow has no live claim; scheduler state is last known; cached roster makes no card", async () => {
  const { modelFor } = await loadStrip();
  const status = { work: [{ project: "p", lane: "a", workId: "w1", state: "active", nextAction: "Build it" }] };
  const view = { running: 1, team: { id: "p", lanes: [] }, lanes: [{ lane: { id: "b" }, members: [{ kind: "worker", agent: { status: "running" } }] }] };
  const input = { projectId: "p", owner: true, status, lanes: [{ id: "a", name: "A" }, { id: "b", name: "B" }] };
  const up = modelFor(input, view, [], [], "up");
  assert.equal(up.running, 1);
  assert.ok(up.nodes.some(n => n.title === "1 agent in flight"));
  for (const link of ["down", "unknown"]) {
    const m = modelFor(input, view, [], [], link);
    assert.equal(m.running, 0, link);
    assert.ok(!m.nodes.some(n => /in flight/.test(n.title)), `${link}: no cached-roster card`);
    assert.deepEqual(m.nodes.filter(n => n.state === "active").map(n => n.label), ["Last known: Building"], link);
    assert.match(lastKnownCopy(link, m.building), /last known: 1 lane building/);
    assert.doesNotMatch(lastKnownCopy(link, m.building), /agents? running|^1 lane building/);
  }
  assert.equal(lastKnownCopy("down", 0), "Runner offline");
});

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const OUT = join(homedir(), ".vibesquad/scratch/VibeSquad/desk-redesign-mock/signal");

test("three placements animate with running agents, go still under reduced motion", { timeout: 120_000, skip }, async t => {
  mkdirSync(join(OUT, "r3"), { recursive: true });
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
      // M1: the rail label sits in the tile's text flow, clear of the icon and a two-digit Needs-you badge.
      const label = page.getByTestId("rail-working-label").first();
      await label.waitFor();
      const box = await page.evaluate(() => {
        const btn = document.querySelector('[data-rail-project] [data-testid="rail-working-label"]').closest("[data-rail-project]");
        const wrap = btn.querySelector(".shell-v2-rail-icon-wrap");
        let badge = wrap.querySelector(".shell-v2-rail-badge");
        if (!badge) { badge = document.createElement("span"); badge.className = "shell-v2-rail-badge"; wrap.append(badge); }
        badge.textContent = "14";
        const r = e => { const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom }; };
        const lab = btn.querySelector('[data-testid="rail-working-label"]');
        return { label: r(lab), badge: r(badge), icon: r(btn.querySelector(".shell-v2-rail-icon")), dot: r(btn.querySelector(".shell-v2-rail-working")), btn: r(btn), clipped: lab.scrollWidth > lab.clientWidth };
      });
      const hit = (a, b) => a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t;
      assert.ok(!hit(box.label, box.badge), `${theme}: label overlaps badge`);
      assert.ok(!hit(box.label, box.icon), `${theme}: label overlaps icon`);
      assert.ok(!hit(box.dot, box.badge), `${theme}: live marker overlaps badge`);
      assert.ok(box.label.l >= box.btn.l - 1 && box.label.r <= box.btn.r + 1 && !box.clipped, `${theme}: label clipped by the rail`);
      await page.screenshot({ path: join(OUT, "r3", `rail-label-1440-${theme}.png`), clip: { x: 0, y: 0, width: 120, height: 400 } });
      await page.screenshot({ path: join(OUT, `signal-1440-${theme}-reduced.png`) });
    }
  });
});
