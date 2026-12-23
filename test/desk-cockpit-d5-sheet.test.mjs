import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("Shell v2 opens the live Decide sheet from a cold desktop load and restores trigger focus", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const decisions = [
      { id: "desk-d5-a", squad: "vibesquad", lane: "riffbot", ask: "First project decision" },
      { id: "desk-d5-b", squad: "second", squadName: "Second project", lane: "desk", ask: "Second project decision" },
    ].map(item => ({ ...item, kind: "yesno", lean: "A", alts: ["A · Go", "B · Wait"], ts: Date.now() }));
    const writes = [];
    const { page } = await openPage({
      url: `${baseUrl}/?demo=1&focus=1`,
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");`,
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
    const sheet = page.getByRole("dialog", { name: "Needs you", exact: true });
    await sheet.waitFor();
    await sheet.getByRole("region", { name: "Decision feed" }).waitFor();
    assert.equal(await sheet.getByRole("button", { name: "Close", exact: true }).evaluate(el => el === document.activeElement), true);
    assert.equal(await sheet.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
    }), true);
    await sheet.getByText("First project decision", { exact: true }).waitFor();
    await sheet.getByText("Second project decision", { exact: true }).waitFor();
    await page.clock.install();
    await sheet.getByTestId("boring-decision-alt-desk-d5-a-0").click();
    const send = sheet.getByTestId("boring-decision-send-btn");
    await send.evaluate(button => { button.click(); button.click(); });
    const undo = sheet.getByTestId("boring-decision-undo-btn");
    await undo.waitFor();
    assert.match(await sheet.getByTestId("boring-decision-undo-msg").innerText(), /in 8s/);
    await undo.click();
    await page.clock.fastForward(8_100);
    assert.deepEqual(writes, []);
    await send.click();
    await undo.waitFor();
    const sentOnUnmount = page.waitForResponse(
      res => res.url().endsWith("/__vibesquad/decisions/answer") && res.request().method() === "POST",
    );
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });
    await sentOnUnmount;
    assert.equal(await trigger.evaluate(el => el === document.activeElement), true);
    assert.equal(await trigger.getAttribute("aria-expanded"), "false");
    const expectedWrites = [{ answers: [{ id: "desk-d5-a", choice: "alt:0" }] }];
    assert.deepEqual(writes, expectedWrites);
    await page.clock.fastForward(8_100);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(writes, expectedWrites);
  });
});
