import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("right stack shares Decision Desk state after a failed send and a successful retry", { skip, timeout: 120_000 }, async t => {
  const decision = { id: "d3", squad: "vibesquad", lane: "desk", ask: "Which review goes first?", kind: "yesno",
    decides: "Sets the next review in the queue.", lean: "B", alts: ["A: Review audio", "B: Review layout"], ts: Date.now() };
  const alert = { id: "disk", squad: "vibesquad", lane: "vibesquad", askerId: "vibesquad-server", ask: "Disk low on C", ts: Date.now() };
  const additional = Array.from({ length: 6 }, (_, index) => ({
    ...decision, id: `d3-${index}`, ask: `Review request ${index + 1}`,
  }));
  let showQueue = false;
  let delivered = false;
  const answers = [];
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: {
          items: showQueue ? [alert, ...additional] : delivered ? [alert] : [alert, decision],
        } })],
        ["**/__vibesquad/decisions/answer", async route => {
          answers.push(route.request().postDataJSON().answers);
          delivered = answers.length > 1;
          await route.fulfill({ json: { ok: delivered, results: [
            { id: decision.id, status: delivered ? "delivered" : "failed", error: delivered ? undefined : "Recipient offline" },
          ] } });
        }],
      ],
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=needs-you",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
    });
    const stack = page.getByTestId("shell-v2-right-stack");
    const needs = stack.getByRole("region", { name: "Needs you" });
    const disclosure = needs.getByRole("button", { name: /^Needs you/ });
    await disclosure.click();
    const option = needs.getByRole("button", { name: "B: Review layout" });
    await option.waitFor();
    assert.match(await needs.getByRole("listitem").first().innerText(), /Sets the next review in the queue/);
    assert.equal(await needs.getByText(alert.ask).count(), 0);
    await option.click();
    await needs.getByRole("alert").filter({ hasText: "Recipient offline" }).waitFor();
    assert.equal(await needs.getByRole("heading", { level: 2, name: "Needs you 1" }).count(), 1);
    await option.click();
    await needs.getByText("No open decisions.").waitFor();
    assert.deepEqual(answers, [[{ id: "d3", choice: "alt:1" }], [{ id: "d3", choice: "alt:1" }]]);
    const main = await page.getByTestId("boring-main").boundingBox();
    const right = await stack.boundingBox();
    assert.ok(right.x >= main.x + main.width && right.x + right.width <= 1920);
    await page.setViewportSize({ width: 700, height: 844 });
    const toggle = stack.getByRole("button", { name: "Needs you, Bugs and Overlord" });
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    assert.equal(await needs.count(), 0);
    await toggle.click();
    await needs.getByText("No open decisions.").waitFor();
    const narrowMain = await page.getByTestId("boring-main").boundingBox();
    const narrowStack = await stack.boundingBox();
    assert.ok(narrowStack.y >= narrowMain.y + narrowMain.height && narrowStack.y + narrowStack.height <= 844);
    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.equal(await stack.count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));

    showQueue = true;
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.reload();
    await stack.waitFor();
    if (await toggle.isVisible()) await toggle.click();
    await disclosure.click();
    await needs.getByRole("link", { name: "1 more" }).waitFor();
    assert.equal(await needs.getByRole("listitem").count(), 5);
    assert.equal(await needs.getByRole("heading", { level: 2, name: "Needs you 6" }).count(), 1);
    assert.equal(await needs.getByText(alert.ask).count(), 0);
  });
});
