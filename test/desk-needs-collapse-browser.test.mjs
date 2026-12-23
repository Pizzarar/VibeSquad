import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// One Decide (idea-3140): 0 asks keeps the Decide badge hidden; asks across all awake projects count in the one Decide button and live on Decide. No rail Needs-you region or header needs chip.
// ?calm=1 is the demo cast without anyone asking for the owner, so the 0-ask state is real.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const ask = (id, squad = "vibesquad") => ({ id, squad, lane: "desk", ask: `Ask ${id}`, kind: "yesno", decides: "Sets things.", lean: "Yes", alts: ["Yes", "No"], ts: Date.now() });
const COCKPIT = "/?demo=1&riff=1&calm=1&team=vibesquad";
const DESK = COCKPIT + "&view=decisions";

async function visit(t, items, path, body) {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items } })],
      ],
      url: baseUrl + path,
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
    });
    await page.getByTestId("shell-v2-right-stack").waitFor();
    await body(page);
  });
}
const railCount = page => page.getByTestId("shell-v2-right-stack").locator(".shell-v2-right-count").first().innerText();

test("0 asks: no Needs-you column, rail region or needs chip; Decide button shows 0 via title", { skip }, async t => {
  await visit(t, [], COCKPIT, async page => {
    const stack = page.getByTestId("shell-v2-right-stack");
    assert.equal(await stack.getByRole("region", { name: "Needs you" }).count(), 0, "no Needs you region in the rail");
    assert.equal(await page.getByTestId("shell-v2-needs-chip").count(), 0, "no header needs chip");
    const decide = page.getByTestId("shell-v2-decide-open");
    assert.equal(await decide.count(), 1, "one Decide button");
    assert.equal(await decide.locator(".shell-v2-decide-count").count(), 0, "no count badge at 0");
    assert.equal(await decide.getAttribute("title"), "0 open across all projects");
    assert.equal(await page.locator("#shell-v2-attention-title").count(), 0, "no Needs-you column");
    assert.equal(await page.getByText("All clear").count(), 0);
    assert.equal(await page.getByText("Send 0 answers").count(), 0);
  });
});

test("asks in another project count in the Decide button and are visible on Decide", { skip }, async t => {
  const other = [ask("h1", "studio"), ask("h2", "studio")];
  await visit(t, [ask("a1"), ...other], COCKPIT, async page => {
    const decide = page.getByTestId("shell-v2-decide-open");
    await decide.locator(".shell-v2-decide-count").getByText("3", { exact: true }).waitFor();
    assert.equal(await page.getByText(/hidden by filter|\+\d+ hidden/).count(), 0);
    assert.equal(await page.getByText("All clear").count(), 0);
    await decide.click();
    const view = page.getByTestId("boring-decisions-view");
    await view.waitFor();
    for (const id of ["a1", "h1", "h2"]) {
      await view.getByTestId(`boring-decision-card-${id}`).waitFor();
    }
  });
});

test("1+ asks: rail stays clear of Needs you; Decide lists the cards", { skip }, async t => {
  await visit(t, [ask("a1"), ask("a2")], COCKPIT, async page => {
    const stack = page.getByTestId("shell-v2-right-stack");
    assert.equal(await stack.getByRole("region", { name: "Needs you" }).count(), 0, "no Needs you region in the rail");
    for (const id of ["boring-decision-pills", "boring-decision-strip", "boring-recent-done", "boring-decision-bar", "boring-decision-summary"]) {
      assert.equal(await stack.getByTestId(id).count(), 0, `${id} stays out of the rail`);
    }
    assert.equal(await page.getByText("Send 0 answers").count(), 0);
    await page.getByTestId("shell-v2-decide-open").click();
    const view = page.getByTestId("boring-decisions-view");
    await view.waitFor();
    for (const id of ["a1", "a2"]) await view.getByTestId(`boring-decision-card-${id}`).waitFor();
  });
});

test("the batch box shows only once an answer is queued (Decide page)", { skip }, async t => {
  await visit(t, [ask("a1"), ask("a2")], DESK, async page => {
    const view = page.getByTestId("boring-decisions-view");
    await view.waitFor();
    const bar = page.getByTestId("boring-decision-bar");
    assert.equal(await bar.count(), 0);
    await view.getByTestId("boring-decision-alt-a1-0").click();
    await bar.waitFor();
    assert.match(await bar.innerText(), /Send 1 answer/);
  });
});

test("Decide keeps Live status and Done recently behind More while filter pills stay in the header", { skip }, async t => {
  await visit(t, [ask("a1"), ask("a2")], DESK, async page => {
    const view = page.getByTestId("boring-decisions-view");
    await view.waitFor();
    await view.getByTestId("boring-decision-pills").waitFor();
    const fold = view.getByTestId("decide-more-fold");
    await fold.locator("summary.boring-decision-more-summary").click();
    assert.equal(await fold.getByTestId("boring-decision-strip").count(), 1, "Live status is behind More");
    assert.equal(await fold.getByRole("region", { name: "Done recently" }).count(), 1, "Done recently is behind More");
  });
});
