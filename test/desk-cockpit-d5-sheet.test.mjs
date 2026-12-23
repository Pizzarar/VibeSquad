import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("Shell v2 opens the live One Decide page from a cold desktop load and flushes pending send on leave", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const decisions = [
      { id: "desk-d5-a", squad: "vibesquad", lane: "riffbot", ask: "First project decision" },
      { id: "desk-d5-b", squad: "second", squadName: "Second project", lane: "desk", ask: "Second project decision" },
    ].map(item => ({ ...item, kind: "yesno", lean: "A", alts: ["A · Go", "B · Wait"], ts: Date.now() }));
    const writes = [];
    const { page } = await openPage({
      url: `${baseUrl}/?demo=1&focus=1`,
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");`,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: decisions } })],
        ["**/__vibesquad/decisions/answer", route => {
          writes.push(route.request().postDataJSON());
          return route.fulfill({ json: { ok: true, results: [] } });
        }],
      ],
    });
    const trigger = page.getByTestId("shell-v2-decide-open");
    await trigger.click();
    assert.equal(await page.getByRole("dialog", { name: "Needs you", exact: true }).count(), 0, "One Decide: no popup sheet dialog");
    const desk = page.getByTestId("boring-decision-desk");
    await desk.waitFor();
    await desk.getByRole("region", { name: "Decision feed" }).waitFor();
    await desk.getByText("First project decision", { exact: true }).waitFor();
    await desk.getByText("Second project decision", { exact: true }).waitFor();
    assert.match(await page.getByTestId("one-decide-count").innerText(), /^2 asks need you$/);
    await page.clock.install();
    await desk.getByTestId("boring-decision-alt-desk-d5-a-0").click();
    const send = desk.getByTestId("boring-decision-send-btn");
    await send.evaluate(button => { button.click(); button.click(); });
    const undo = desk.getByTestId("boring-decision-undo-btn");
    await undo.waitFor();
    assert.match(await desk.getByTestId("boring-decision-undo-msg").innerText(), /in 5s/);
    await undo.click();
    await page.clock.fastForward(5_100);
    assert.deepEqual(writes, []);
    await send.click();
    await undo.waitFor();
    const sentOnUnmount = page.waitForResponse(
      res => res.url().endsWith("/__vibesquad/decisions/answer") && res.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await desk.waitFor({ state: "detached" });
    await sentOnUnmount;
    const expectedWrites = [{ answers: [{ id: "desk-d5-a", choice: "alt:0" }] }];
    assert.deepEqual(writes, expectedWrites);
    await page.clock.fastForward(5_100);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(writes, expectedWrites);
  });
});
