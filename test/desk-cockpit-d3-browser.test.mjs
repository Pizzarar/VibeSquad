import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("right stack shares Decision Desk state after a failed send and a successful retry", { skip, timeout: 120_000 }, async t => {
  const decision = { id: "d3", squad: "vibesquad", lane: "desk", ask: "Which review goes first?", kind: "yesno",
    lean: "B", alts: ["A: Review audio", "B: Review layout"], ts: Date.now() };
  let delivered = false;
  const answers = [];
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: delivered ? [] : [decision] } })],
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
    const option = needs.getByRole("button", { name: "B: Review layout" });
    await option.click();
    await needs.getByRole("alert").filter({ hasText: "Recipient offline" }).waitFor();
    assert.match(await needs.getByRole("heading").innerText(), /Needs you 1/);
    await option.click();
    await needs.getByText("No open decisions.").waitFor();
    assert.deepEqual(answers, [[{ id: "d3", choice: "alt:1" }], [{ id: "d3", choice: "alt:1" }]]);
    const main = await page.getByTestId("boring-main").boundingBox();
    const right = await stack.boundingBox();
    assert.ok(right.x >= main.x + main.width && right.x + right.width <= 1920);
    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.equal(await stack.count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  });
});
