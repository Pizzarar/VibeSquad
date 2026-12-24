// Settings > Unstick VibeSquad: shows what it would close and asks first. The server is a stand-in; nothing real is ever closed.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const shotsDir = process.env.VS_TEST_UNSTICK_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "settings-unstick", "shots");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const agents = [{ id: "rn-overlord", title: "Overlord", status: "idle", model: "m", cwd: "/workspace/VibeSquad", provider: "claude", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" } }];
const teams = [{ id: "vibesquad", name: "VibeSquad", color: "#9b72e8", paths: ["VibeSquad"], lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] }] }];
const row = (pid, name, folder) => ({ pid, startedMs: pid * 1000, sig: `sig-${pid}`, name, folder });
const OURS = [row(510, "VibeSquad server", "/home/u/.vibesquad/worktrees/VibeSquad/a-long-unit-name-that-has-to-wrap-on-a-phone")];
const OTHERS = [row(500, "vite", "/home/u/projects/another-project-with-a-long-folder-name/packages/website"), row(520, "Node program", null)];
const reply = (found, extra = {}) => ({ ok: true, killed: [], skipped: [], found, runner: { healthy: true, restarted: false, needsRestart: false }, ...extra });

const options = ({ skin, replies, asks }) => ({
  url: null,
  contextOptions: { viewport: { width: 1920, height: 1080 } },
  initScript: `
    localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.skin", "${skin ? "final-mock" : "off"}");
    window.EventSource = class {
      constructor() { setTimeout(() => { this.onopen?.(); this.onmessage?.({ data: ${JSON.stringify(JSON.stringify({ kind: "roster", agents }))} }); }, 0); }
      close() {}
    };`,
  routeHandlers: [
    ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
    [/\/__vibesquad\//, (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname.includes("/unstick")) {
        asks.push({ pathname, ...route.request().postDataJSON() });
        const next = replies.shift();
        return route.fulfill(typeof next === "string" ? { contentType: "text/html", body: next } : { json: next });
      }
      if (pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
      if (pathname.endsWith("/health")) return route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, exposedIps: [] } });
      if (pathname.endsWith("/runner/status")) return route.fulfill({ json: { enabled: true } });
      if (pathname.endsWith("/first-run/status")) return route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } });
      if (pathname.endsWith("/log")) return route.fulfill({ json: [] });
      if (pathname.includes("/scheduler/")) return route.fulfill({ json: { ok: true, projects: {}, work: [], events: [], pending: {} } });
      return route.fulfill({ json: { ok: true, items: [], projects: [], rooms: [], stages: {} } });
    }],
  ],
});

for (const skin of [true, false]) {
  test(`Unstick, ${skin ? "new" : "old"} look: lists first, closes only what is picked, fits desktop and phone`, { skip }, async (t) => {
    mkdirSync(shotsDir, { recursive: true });
    const asks = [];
    const replies = [
      reply({ ours: OURS, others: OTHERS }),
      reply({ ours: [], others: OTHERS }, { killed: [{ pid: 510, name: "VibeSquad server" }] }),
      reply({ ours: [], others: [OTHERS[0]] }, { skipped: [{ pid: 520, why: "changed" }] }),
      reply({ ours: [], others: [] }, { runner: { healthy: false, restarted: false, needsRestart: true } }),
      reply({ ours: [], others: [] }, { killed: [{ pid: 200, name: "VibeSquad runner" }], runner: { healthy: true, restarted: true, needsRestart: false } }),
      "<!doctype html><title>VibeSquad</title>",
    ];
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage(options({ skin, replies, asks }));
      await page.goto(`${baseUrl}/?team=vibesquad`);
      await page.waitForTimeout(1000);
      await page.keyboard.press("Control+,");
      if (!(await page.getByTestId("settings-nav-about").isVisible().catch(() => false))) {
        await page.getByTestId("shell-v2-mock-more-trigger").or(page.getByRole("button", { name: "Settings", exact: true })).first().click();
        if (!(await page.getByTestId("settings-nav-about").isVisible())) await page.getByRole("button", { name: "Settings" }).last().click();
      }
      await page.getByTestId("settings-nav-about").click();
      assert.equal(await page.evaluate(() => document.documentElement.dataset.skin === "final-mock"), skin);
      const box = page.getByTestId("settings-unstick");
      const said = (text) => box.getByText(text).waitFor();
      assert.deepEqual(asks, [], "opening Settings asks nothing");

      await box.getByRole("button", { name: "Unstick VibeSquad" }).click();
      const others = page.getByTestId("settings-unstick-others");
      await others.waitFor();
      assert.deepEqual(asks[0], { pathname: "/__vibesquad/unstick/ask", confirmRestart: false });
      assert.equal(await others.getByRole("checkbox", { checked: true }).count(), 0, "none ticked by default");
      assert.equal(await page.getByTestId("settings-unstick-close-ticked").isDisabled(), true);

      const showList = async () => {
        replies.unshift(reply({ ours: OURS, others: OTHERS }));
        await page.getByTestId("settings-nav-about").click({ timeout: 5000 });
        await box.getByRole("button", { name: "Unstick VibeSquad" }).click({ timeout: 5000 });
        await others.waitFor();
      };
      for (const [name, width, height] of [["desktop", 1920, 1080], ["phone", 390, 844], ["small", 320, 720]]) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(500);
        // Crossing the phone width rebuilds the page, so ask again there.
        if (!(await others.isVisible())) await showList();
        await box.scrollIntoViewIfNeeded();
        await page.waitForTimeout(300);
        const over = await box.evaluate((el) => [document.documentElement.scrollWidth > window.innerWidth, ...[el, ...el.querySelectorAll("*")].map((n) => n.getBoundingClientRect().right > window.innerWidth + 1 || (n.clientWidth > 0 && n.scrollWidth > n.clientWidth + 1))].some(Boolean));
        assert.equal(over, false, `fits at ${width}px`);
        await page.screenshot({ path: join(shotsDir, `${skin ? "new" : "old"}-${name}.png`) });
      }
      await page.setViewportSize({ width: 1920, height: 1080 });
      await page.waitForTimeout(500);
      if (!(await others.isVisible())) await showList();
      asks.splice(1);

      // The main button closes ours only, even with another program ticked.
      await others.getByRole("checkbox").first().check();
      await page.getByTestId("settings-unstick-close-ours").click();
      await said("Closed 1 program.");
      assert.deepEqual(asks[1].close, [{ pid: 510, startedMs: 510000, sig: "sig-510" }]);
      assert.equal(await others.getByRole("checkbox", { checked: true }).count(), 0, "a new list starts unticked");

      await others.getByRole("checkbox").nth(1).check();
      await page.getByTestId("settings-unstick-close-ticked").click();
      await said(/Left 1 program alone/);
      assert.deepEqual(asks[2].close, [{ pid: 520, startedMs: 520000, sig: "sig-520" }]);

      await box.getByRole("button", { name: "Check again" }).click();
      await said("Nothing to close.");
      await page.getByTestId("settings-unstick-confirm").click();
      await said(/restarted and working/);
      assert.deepEqual(asks[4], { pathname: "/__vibesquad/unstick/ask", confirmRestart: true });

      await box.getByRole("button", { name: "Check again" }).click();
      await said(/Restart VibeSquad, then try again/);
    });
  });
}
