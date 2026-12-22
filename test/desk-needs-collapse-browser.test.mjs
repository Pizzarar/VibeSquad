import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// One Needs-you (rail only): 0 asks folds it away; asks elsewhere count in the one number and point to the Decision Desk. No middle column, no chip.
// ?calm=1 is the demo cast without anyone asking for the owner, so the 0-ask state is real.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const ask = (id, squad = "vibesquad") => ({ id, squad, lane: "desk", ask: `Ask ${id}`, kind: "yesno", decides: "Sets things.", lean: "Yes", alts: ["Yes", "No"], ts: Date.now() });
const COCKPIT = "/?demo=1&riff=1&calm=1&team=vibesquad";
const DESK = COCKPIT + "&view=decisions";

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
    await page.getByTestId("shell-v2-right-stack").waitFor();
    await body(page);
  });
}
const railCount = page => page.getByTestId("shell-v2-right-stack").locator(".shell-v2-right-count").first().innerText();

test("0 asks: no Needs-you column or chip; the rail lists nothing; the centre keeps the width", { skip, timeout: 90_000 }, async t => {
  await visit(t, [], COCKPIT, async page => {
    const stack = page.getByTestId("shell-v2-right-stack");
    assert.equal(await stack.getByRole("region", { name: "Needs you" }).getByRole("listitem").count(), 0, "nothing listed in the rail");
    assert.equal(await stack.locator(".shell-v2-right-count").count(), 0, "no count at 0");
    assert.equal(await page.getByTestId("shell-v2-needs-chip").count(), 0);
    assert.equal(await page.locator("#shell-v2-attention-title").count(), 0, "no Needs-you column");
    assert.equal(await page.getByText("No open decisions.").count(), 0);
    assert.equal(await page.getByText("All clear").count(), 0);
    assert.equal(await page.getByText("Send 0 answers").count(), 0);
  });
});

test("asks in another project count in the one number and point to the Decision Desk; never hidden by filter", { skip, timeout: 90_000 }, async t => {
  const other = [ask("h1", "studio"), ask("h2", "studio")];
  await visit(t, [ask("a1"), ...other], COCKPIT, async page => {
    const needs = page.getByTestId("shell-v2-right-stack").getByRole("region", { name: "Needs you" });
    await needs.getByText("Ask a1").waitFor();
    assert.equal((await railCount(page)).trim(), "3", "the Decide total");
    assert.match(await needs.getByTestId("needs-you-elsewhere").innerText(), /^2 more in other lanes\/projects → Decision Desk$/);
    assert.equal(await page.getByText(/hidden by filter|\+\d+ hidden/).count(), 0);
    assert.equal(await page.getByText("All clear").count(), 0);
    await needs.getByTestId("needs-you-elsewhere").getByRole("link").click();
    await page.getByText("Ask h1").first().waitFor();
  });
});

test("1+ asks: only the cards are on screen in the rail, with More closed", { skip, timeout: 90_000 }, async t => {
  await visit(t, [ask("a1"), ask("a2")], COCKPIT, async page => {
    const stack = page.getByTestId("shell-v2-right-stack");
    assert.equal(await stack.getByRole("region", { name: "Needs you" }).getByRole("listitem").count(), 2);
    for (const id of ["boring-decision-pills", "boring-decision-strip", "boring-recent-done", "boring-decision-bar", "boring-decision-summary"]) {
      assert.equal(await stack.getByTestId(id).count(), 0, `${id} stays behind More`);
    }
    assert.equal(await page.getByText("Send 0 answers").count(), 0);
  });
});

test("the batch box shows only once an answer is queued (Decision Desk page)", { skip, timeout: 90_000 }, async t => {
  await visit(t, [ask("a1"), ask("a2")], DESK, async page => {
    const bar = page.getByTestId("boring-decision-bar");
    assert.equal(await bar.count(), 0);
    await page.getByTestId("shell-v2-workspace").getByRole("button", { name: "Yes", exact: true }).first().click();
    await bar.waitFor();
    assert.match(await bar.innerText(), /Send 1 answer/);
  });
});

test("More holds the filters, Live status and Done recently (they moved to the Decision Desk page; the rail keeps its own More)", { skip, timeout: 90_000 }, async t => {
  const holds = async (more, button) => {
    await button.click();
    assert.equal(await button.getAttribute("aria-expanded"), "true");
    for (const id of ["boring-decision-pills", "boring-decision-strip", "boring-recent-done"]) {
      assert.equal(await more.getByTestId(id).count(), 1, `${id} is behind More`);
    }
    // Standing waivers render only outside demo mode (their server route is not stubbed here); the cards instance never owns them.
  };
  await visit(t, [ask("a1"), ask("a2")], DESK, async page => {
    const more = page.getByTestId("workspace-needs-more");
    await holds(more, more.getByRole("button", { name: "More" }));
  });
  await visit(t, [ask("a1"), ask("a2")], COCKPIT, async page => {
    await holds(page.getByTestId("needs-you-more"), page.getByTestId("needs-you-more-toggle"));
  });
});
