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
  const alerts = [
    { id: "disk", askerId: "vibesquad-server", ask: "Disk low on C: 2.0 GB free (4%)." },
    { id: "scratch", askerId: "rn-lead", ask: "Scratch budget exceeded (studio): old builds" },
    { id: "pool", askerId: "plugin", lane: "security", ask: "No eligible pool for Review." },
  ].map(alert => ({ squad: "vibesquad", lane: "vibesquad", ts: Date.now(), ...alert }));
  const action = { ...alerts[1], id: "sweep", ask: "Review scratch cleanup", kind: "action",
    action: { verb: "sweep-apply", args: { project: "studio" } } };
  const proposal = { ...decision, id: "proposal", askerId: "plugin", cardType: "proposal", ask: "Apply the layout proposal?" };
  const additional = Array.from({ length: 6 }, (_, index) => ({
    ...decision, id: `d3-${index}`, ask: `Review request ${index + 1}`,
  }));
  const fourOptions = {
    ...decision, id: "four-options", ask: "Choose a review scope", lean: "Review audio and transitions",
    alts: ["Review audio and transitions", "Review layout and typography", "Review navigation and shortcuts"],
  };
  const duplicateLean = {
    ...decision, id: "same-lean", ask: "Review layout only?", lean: "Review layout", alts: [" Review layout "],
  };
  const blankLean = {
    ...decision, id: "blank-lean", ask: "Review with no suggestion?", lean: " ", alts: [" ", "Review layout"],
  };
  let inboxAvailable = false;
  const retryResponse = Promise.withResolvers();
  let showQueue = false;
  let delivered = false;
  const answers = [];
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/inbox?teamId=vibesquad", async route => {
          if (!inboxAvailable) return route.fulfill({ status: 503 });
          await retryResponse.promise;
          return route.fulfill({ json: { ok: true, cards: [] } });
        }],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: {
          items: showQueue ? [...alerts, fourOptions, duplicateLean, blankLean, action, proposal, ...additional] : delivered ? alerts : [...alerts, decision],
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
    const option = needs.getByRole("button", { name: "B: Review layout" });
    // B4: the list holds every Needs-you card, so the decision row starts folded; open it to reach its answers.
    // A lone card opens itself while the other rows are still loading, so fold state is read, not assumed.
    const head = needs.getByRole("button", { name: "Which review goes first?" });
    await head.waitFor();
    await needs.getByRole("heading", { level: 2, name: "Needs you this project 6" }).waitFor();
    if (await head.getAttribute("aria-expanded") !== "true") await head.click();
    await option.waitFor();
    assert.equal(await disclosure.getAttribute("aria-expanded"), "true");
    assert.match(await needs.getByRole("listitem").first().innerText(), /Sets the next review in the queue/);
    for (const alert of alerts) assert.equal(await needs.getByText(alert.ask).count(), 0);
    const hits = stack.getByRole("region", { name: "Bugs hits" });
    const hitsToggle = hits.getByRole("button", { name: "Bugs hits", exact: true });
    const hitsError = hits.getByRole("alert").filter({ hasText: "Could not load preview hits." });
    // The open decision keeps Bugs hits to its header; opening it by hand shows the error.
    await hitsToggle.waitFor();
    assert.equal(await hitsToggle.getAttribute("aria-expanded"), "false");
    assert.equal(await hitsError.isVisible(), false);
    await hitsToggle.click();
    await hitsError.waitFor();
    assert.equal(await hitsToggle.getAttribute("aria-expanded"), "true");
    assert.equal(await disclosure.getAttribute("aria-expanded"), "true");
    inboxAvailable = true;
    try {
      await hitsError.getByRole("button", { name: "Retry" }).click();
      await hits.getByRole("status").filter({ hasText: "Loading preview hits" }).waitFor({ timeout: 3000 });
    } finally {
      retryResponse.resolve();
    }
    assert.equal(await hitsToggle.getAttribute("aria-expanded"), "true");
    await hits.getByRole("status").filter({ hasText: "No hits yet." }).waitFor();
    assert.equal(await hitsError.count(), 0);
    await option.click();
    await needs.getByRole("alert").filter({ hasText: "Recipient offline" }).waitFor();
    assert.equal(await needs.getByRole("heading", { level: 2, name: "Needs you this project 6" }).count(), 1);
    await option.click();
    // The answered decision leaves the list; the other five Needs-you cards (attention, blocked) keep the section open.
    await needs.locator('[data-need-id="d3"]').waitFor({ state: "detached" });
    await needs.getByRole("heading", { level: 2, name: "Needs you this project 5" }).waitFor();
    assert.equal(await disclosure.getAttribute("aria-expanded"), "true");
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
    await needs.getByRole("heading", { level: 2, name: "Needs you this project 5" }).waitFor();
    assert.equal(await needs.locator('[data-need-id="d3"]').count(), 0);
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
    await needs.getByRole("button", { name: "6 more", exact: true }).waitFor();
    // The cap (5) applies to decision rows; B4's attention cards (5 here) are listed besides them.
    assert.equal(await needs.getByRole("listitem").count(), 10);
    assert.equal(await needs.locator("li.shell-v2-right-decision:not(.shell-v2-right-need)").count(), 5);
    // 11 decisions + 5 attention cards.
    assert.equal(await needs.getByRole("heading", { level: 2, name: "Needs you this project 16", exact: true }).count(), 1);
    for (const alert of alerts) assert.equal(await needs.getByText(alert.ask).count(), 0);
    await needs.getByRole("heading", { name: action.ask }).waitFor();
    await needs.getByRole("heading", { name: proposal.ask }).waitFor();
    await stack.evaluate(element => Object.assign(element.style, { width: "304px", boxSizing: "border-box" }));
    // Rows are folded to one line (L1); the owner opens the row to see its options.
    for (const ask of [fourOptions.ask, duplicateLean.ask, blankLean.ask]) await needs.getByRole("button", { name: ask, exact: true }).click();
    const choices = needs.getByRole("group", { name: fourOptions.ask });
    const buttons = await choices.getByRole("button").evaluateAll(elements => elements.map(element => {
      const { width, height, top } = element.getBoundingClientRect();
      return { width, height, top, padding: getComputedStyle(element).paddingInlineStart };
    }));
    assert.equal(buttons.length, 4);
    for (const button of buttons) {
      assert.ok(button.width >= 60 && button.height >= 24, JSON.stringify(button));
      assert.equal(button.padding, "5px");
    }
    assert.ok(buttons.some(button => button.top > buttons[0].top), "options should wrap");
    assert.ok(await stack.evaluate(element => element.scrollWidth <= element.clientWidth));
    assert.ok(await choices.evaluate(element => element.scrollWidth <= element.clientWidth));

    const single = needs.getByRole("group", { name: duplicateLean.ask });
    assert.equal(await single.getByRole("button").count(), 2);
    await single.getByRole("button", { name: "Not that" }).waitFor({ timeout: 3000 });
    assert.equal(await needs.getByRole("group", { name: blankLean.ask }).locator(".suggested").count(), 0);
  });
});
