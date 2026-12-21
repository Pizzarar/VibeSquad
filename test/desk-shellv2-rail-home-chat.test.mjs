import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("with no project selected the rail lists projects, offers New project, and the hub Overlord chat is live", { timeout: 90_000, skip }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&view=home",
      contextOptions: { viewport: { width: 1600, height: 900 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      routeHandlers: [["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner" } })]],
    });
    const rail = page.getByRole("navigation", { name: "Projects", exact: true });
    await rail.waitFor();
    assert.ok(await rail.locator("[data-rail-project]").count() > 0, "projects listed in the rail");
    assert.equal(await rail.getByRole("button", { name: "New project", exact: true }).count(), 1);
    await rail.getByRole("button", { name: "New project", exact: true }).click();
    await page.getByTestId("new-squad-name").waitFor();
    await page.keyboard.press("Escape");
    const chat = page.locator("#shell-v2-overlord-chat");
    await chat.locator("textarea").first().waitFor({ timeout: 15_000 });
    assert.equal(await chat.getByText("Choose a project to chat").count(), 0);
    // The chat is the hub Overlord's, not just any composer.
    await chat.getByRole("heading", { name: "Overlord" }).waitFor();
    assert.match(await chat.locator("textarea").first().getAttribute("placeholder") ?? "", /Overlord/);
    assert.equal(await chat.getByText("No Overlord is running").count(), 0);
    assert.match(await chat.locator("header").first().innerText(), /directing \d+ lanes?/);
    // The rail's Decide opens in-app and keeps the session query (a full reload would drop ?demo and the chat).
    await page.evaluate(() => { window.__noReload = true; });
    await rail.getByRole("link", { name: /^Decide/ }).click();
    await page.getByText("Decision Desk").first().waitFor({ timeout: 15_000 });
    assert.equal(await page.evaluate(() => window.__noReload === true), true, "no full page reload");
    assert.match(page.url(), /demo=1/);
  });
});

for (const [width, height] of [[1280, 720], [1600, 900]]) {
  for (const view of ["home", "decisions"]) {
    test(`a composer is visible without opening anything at ${width}x${height} on ${view}`, { timeout: 90_000, skip }, async t => {
      await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
        const { page } = await openPage({
          url: baseUrl + `/?demo=1&riff=1&view=${view}`,
          contextOptions: { viewport: { width, height } },
          initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
          routeHandlers: [["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner" } })]],
        });
        const area = page.locator("#shell-v2-overlord-chat textarea").first();
        await area.waitFor({ timeout: 15_000 });
        const box = await area.boundingBox();
        assert.ok(box && box.width > 150 && box.height > 20, `composer usable: ${JSON.stringify(box)}`);
        assert.ok(box.y + box.height <= height && box.x + box.width <= width, "composer inside the viewport");
      });
    });
  }
}

test("the Lead lane composer is not collapsed at 1600x900", { timeout: 90_000, skip }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=demo-lead-vs",
      contextOptions: { viewport: { width: 1600, height: 900 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      routeHandlers: [["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner" } })]],
    });
    const area = page.locator(".shell-v2-center footer.composer textarea").first();
    await area.waitFor({ timeout: 15_000 });
    const box = await area.boundingBox();
    assert.ok(box && box.width > 200 && box.height > 30, `lane composer usable: ${JSON.stringify(box)}`);
  });
});
