import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// Needs you folds away with nothing to act on: 0 asks is a chip, never an empty column or "All clear" while asks exist.
// ?calm=1 is the demo cast without anyone asking for the owner, so the 0-ask state is real.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const ask = (id, squad = "vibesquad") => ({ id, squad, lane: "desk", ask: `Ask ${id}`, kind: "yesno", decides: "Sets things.", lean: "Yes", alts: ["Yes", "No"], ts: Date.now() });
const COCKPIT = "/?demo=1&riff=1&calm=1&team=vibesquad";
const WORKSPACE = COCKPIT + "&focus=needs-you";

async function visit(t, items, path, body) {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items } })],
      ],
      url: baseUrl + path,
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
    });
    await page.getByTestId("shell-v2-needs-chip").first().waitFor();
    await body(page);
  });
}
const chipCount = page => page.getByTestId("needs-chip-count").first().innerText();
const centreWidth = async page => (await page.locator(".shell-v2-center").boundingBox()).width;

test("0 asks: no Needs-you column or section, a chip reading 0, a wider centre", { skip, timeout: 90_000 }, async t => {
  let withAsks;
  await visit(t, [ask("a1"), ask("a2")], WORKSPACE, async page => { withAsks = await centreWidth(page); });
  await visit(t, [], WORKSPACE, async page => {
    assert.equal(await chipCount(page), "0");
    assert.equal(await page.getByTestId("shell-v2-needs-chip").first().getAttribute("data-empty"), "true");
    assert.equal(await page.getByTestId("shell-v2-workspace").getAttribute("data-no-needs"), "true");
    assert.equal(await page.locator("#shell-v2-attention-title").isVisible(), false, "the Needs-you column title is gone");
    assert.equal(await page.getByText("All clear").first().isVisible().catch(() => false), false);
    assert.ok(await centreWidth(page) > withAsks + 100, "the centre takes the column's width");
  });
  await visit(t, [], COCKPIT, async page => {
    const stack = page.getByTestId("shell-v2-right-stack");
    assert.equal(await chipCount(page), "0");
    assert.equal(await page.getByTestId("shell-v2-needs-chip").first().getAttribute("data-empty"), "true");
    assert.equal(await stack.getByRole("region", { name: "Needs you" }).count(), 0, "no Needs-you section in the rail");
    assert.equal(await page.getByText("No open decisions.").count(), 0);
    assert.equal(await page.getByText("Send 0 answers").count(), 0);
  });
});

test("asks hidden by the project filter count on the chip and never read All clear", { skip, timeout: 90_000 }, async t => {
  const other = [ask("h1", "studio"), ask("h2", "studio")];
  await visit(t, other, WORKSPACE, async page => {
    // The owner's filter hides the project the asks are in (pills live behind More).
    assert.equal(await chipCount(page), "2");
    const more = page.getByTestId("workspace-needs-more");
    await more.getByRole("button", { name: "More" }).click();
    await more.getByTestId("boring-decision-pill-studio").click();
    const chip = page.getByTestId("shell-v2-needs-chip").first();
    await page.waitForFunction(() => document.querySelector('[data-testid="needs-chip-count"]')?.textContent === "0");
    assert.match(await chip.innerText(), /\+2 hidden/);
    assert.equal(await chip.evaluate(el => el.tagName), "BUTTON", "the chip is the way in to the hidden asks");
    assert.equal(await page.getByText("All clear").first().isVisible().catch(() => false), false);
    await chip.click();
    await page.getByText("Ask h1").first().waitFor();
    assert.equal(await chipCount(page), "2");
  });
  await visit(t, other, COCKPIT, async page => {
    const needs = page.getByTestId("shell-v2-right-stack").getByRole("region", { name: "Needs you" });
    await needs.getByText("Ask h1").waitFor();
    assert.equal(await chipCount(page), "2", "the chip and the panel read the same number");
    assert.equal(await page.getByText("All clear").count(), 0);
  });
});

test("1+ asks: only the cards are on screen, with More closed", { skip, timeout: 90_000 }, async t => {
  const items = [ask("a1"), ask("a2")];
  const quiet = async (page, root) => {
    for (const id of ["boring-decision-pills", "boring-decision-strip", "boring-recent-done", "boring-decision-bar", "boring-decision-summary"]) {
      assert.equal(await root.getByTestId(id).count(), 0, `${id} stays behind More`);
    }
    assert.equal(await page.getByText("Send 0 answers").count(), 0);
  };
  await visit(t, items, WORKSPACE, async page => {
    assert.equal(await chipCount(page), "2");
    await page.getByText("Ask a1").first().waitFor();
    await page.getByText("Ask a2").first().waitFor();
    await quiet(page, page.getByTestId("shell-v2-workspace"));
    assert.equal(await page.getByTestId("workspace-needs-more").getByRole("button", { name: "More" }).getAttribute("aria-expanded"), "false");
  });
  await visit(t, items, COCKPIT, async page => {
    const stack = page.getByTestId("shell-v2-right-stack");
    assert.equal(await stack.getByRole("region", { name: "Needs you" }).getByRole("listitem").count(), 2);
    await quiet(page, stack);
  });
});

test("the batch box shows only once an answer is queued", { skip, timeout: 90_000 }, async t => {
  await visit(t, [ask("a1"), ask("a2")], WORKSPACE, async page => {
    const bar = page.getByTestId("boring-decision-bar");
    assert.equal(await bar.count(), 0);
    const card = page.getByTestId("shell-v2-workspace").getByRole("button", { name: "Yes", exact: true }).first();
    await card.click();
    await bar.waitFor();
    assert.match(await bar.innerText(), /Send 1 answer/);
  });
});

test("More holds the filters, Live status and Done recently", { skip, timeout: 90_000 }, async t => {
  const holds = async (more, button) => {
    await button.click();
    assert.equal(await button.getAttribute("aria-expanded"), "true");
    for (const id of ["boring-decision-pills", "boring-decision-strip", "boring-recent-done"]) {
      assert.equal(await more.getByTestId(id).count(), 1, `${id} is behind More`);
    }
    // Standing waivers render only outside demo mode (their server route is not stubbed here); the cards instance never owns them.
  };
  await visit(t, [ask("a1"), ask("a2")], WORKSPACE, async page => {
    const more = page.getByTestId("workspace-needs-more");
    await holds(more, more.getByRole("button", { name: "More" }));
  });
  await visit(t, [ask("a1"), ask("a2")], COCKPIT, async page => {
    await holds(page.getByTestId("needs-you-more"), page.getByTestId("needs-you-more-toggle"));
  });
});
