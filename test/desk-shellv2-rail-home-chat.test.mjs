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
  });
});
