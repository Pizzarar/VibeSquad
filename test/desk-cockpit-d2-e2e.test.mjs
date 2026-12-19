import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const exe = findBrowser();
const pw = resolvePlaywright({ npx: false });
const skip = browserSkipReason({ pw, exe });

test("transport controls fit, save once, retain saved settings and gate shipping", { timeout: 120_000, skip }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let enabled = false;
    let refuse = true;
    const writes = [];
    const project = "vibesquad";
    const routeHandlers = [
      ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
      ["**/__vibesquad/scheduler/**", route => route.fulfill({ json: {
        projects: { [project]: { spendingLimit: { maxUsd: 20 } } },
        work: [{ workId: "active", project, lane: project, state: "active", spend: { usd: 5, tokens: 1000 },
          deadlineAt: "2026-12-20T01:00:00Z" }],
      } })],
      ["**/__vibesquad/leave?*", route => route.fulfill({ json: { projects: [{ id: project, keepBuilding: enabled }] } })],
      ["**/__vibesquad/teams/*/keep-building", route => {
        const { enabled: next } = route.request().postDataJSON();
        writes.push(next);
        if (refuse) return route.fulfill({ status: 503, json: { error: "Could not save setting." } });
        enabled = next;
        return route.fulfill({ json: { ok: true } });
      }],
    ];
    const initScript = 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")';
    const { page } = await openPage({
      routeHandlers, url: baseUrl + "/?demo=1&riff=1&focus=usage",
      contextOptions: { viewport: { width: 1920, height: 1080 } }, initScript, defaultTimeout: 8_000,
    });
    const station = page.getByTestId("boring-station-bar");
    const bar = page.getByTestId("shell-v2-transport-bar");
    const keep = page.getByTestId("shell-v2-keep-building");
    const chooseProject = async () => {
      await station.getByRole("button", { name: "Projects", exact: true }).click();
      await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
    };
    await bar.waitFor();
    await chooseProject();
    await bar.getByText("Spend $5 / $20", { exact: true }).waitFor();
    await bar.getByText("8:00 PM ET", { exact: true }).waitFor();
    assert.equal(await bar.getByTestId("shell-v2-hold-all").count(), 1);

    const checkControls = () => bar.evaluate(node => [...node.querySelectorAll("button")].filter(button => {
      const box = button.getBoundingClientRect();
      if (!box.width) return false;
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return box.left < 0 || box.right > innerWidth || !button.contains(hit);
    }).map(button => button.textContent));
    assert.deepEqual(await checkControls(), []);
    await page.setViewportSize({ width: 700, height: 844 });
    assert.deepEqual(await checkControls(), []);
    await page.setViewportSize({ width: 1920, height: 1080 });

    await keep.click();
    await bar.getByRole("alert").getByText("Could not save setting.").waitFor();
    assert.equal(await keep.getAttribute("aria-checked"), "false");
    refuse = false;
    await keep.evaluate(button => { button.click(); button.click(); });
    await page.locator('[data-testid="shell-v2-keep-building"][aria-checked="true"]').waitFor();
    assert.deepEqual(writes, [true, true]);

    const ship = page.getByTestId("shell-v2-ship-wave");
    await ship.click();
    const dialog = bar.getByRole("dialog", { name: "Ship wave · VibeSquad" });
    await dialog.waitFor();
    assert.equal(await dialog.getByRole("button", { name: "Confirm ship" }).isDisabled(), true);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await ship.evaluate(button => document.activeElement === button), true);

    await page.reload();
    await bar.waitFor();
    if (!(await keep.count())) await chooseProject();
    await page.locator('[data-testid="shell-v2-keep-building"][aria-checked="true"]').waitFor();

    const phone = await openPage({
      routeHandlers, url: baseUrl + "/?demo=1&riff=1&focus=usage",
      contextOptions: { viewport: { width: 320, height: 844 }, isMobile: true, hasTouch: true },
      initScript, defaultTimeout: 8_000,
    });
    await phone.page.getByTestId("phone-cockpit").waitFor();
    assert.equal(await phone.page.getByTestId("shell-v2-transport-bar").count(), 0);
    assert.equal(await phone.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
});
