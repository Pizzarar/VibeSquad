import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("right stack shares Decision Desk state after a failed send and a successful retry", { skip }, async t => {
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
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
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
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
    });
    const stack = page.getByTestId("shell-v2-right-stack");
    // One Decide: no Needs you region in the right stack; Bugs hits stays in the rail and Decide carries all asks.
    assert.equal(await stack.getByRole("region", { name: "Needs you" }).count(), 0, "One Decide: no Needs you region in right stack");
    const decideBtn = page.getByTestId("shell-v2-decide-open");
    await decideBtn.waitFor();
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-decide-open"]')?.textContent?.includes("4"));
    const hits = stack.getByRole("region", { name: "Bugs hits" });
    const hitsToggle = hits.getByRole("button", { name: "Bugs hits", exact: true });
    const hitsError = hits.getByRole("alert").filter({ hasText: "Could not load preview hits." });
    await hitsToggle.waitFor();
    await hitsError.waitFor();
    assert.equal(await hitsToggle.getAttribute("aria-expanded"), "true");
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
    const main = await page.getByTestId("boring-main").boundingBox();
    const right = await stack.boundingBox();
    assert.ok(right.x >= main.x + main.width && right.x + right.width <= 1920);

    // Narrow desktop keeps the right stack below main; phone width switches to PhoneCockpit.
    await page.setViewportSize({ width: 700, height: 844 });
    const toggle = stack.locator(".shell-v2-right-toggle");
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    await toggle.click();
    assert.equal(await stack.getByRole("region", { name: "Needs you" }).count(), 0);
    const narrowMain = await page.getByTestId("boring-main").boundingBox();
    const narrowStack = await stack.boundingBox();
    assert.ok(narrowStack.y >= narrowMain.y + narrowMain.height && narrowStack.y + narrowStack.height <= 844, JSON.stringify({ narrowMain, narrowStack }));
    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.equal(await stack.count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));

    // Open Decide and verify failed send keeps the card and successful retry removes it.
    await page.setViewportSize({ width: 1920, height: 1080 });
    await decideBtn.waitFor();
    await decideBtn.click();
    const desk = page.getByTestId("boring-decision-desk");
    await desk.waitFor();
    const card = desk.locator('[data-ask-id="d3"]');
    await card.waitFor();
    assert.match(await card.innerText(), /Sets the next review in the queue/);
    const option = card.getByRole("button", { name: "B: Review layout" });
    await option.click();
    await desk.getByTestId("boring-decision-send-btn").click();
    await desk.getByTestId("boring-decision-send-now-btn").click();
    await desk.getByText(/Recipient offline/).waitFor();
    assert.equal(await card.count(), 1, "failed send keeps card on Decide");
    // Retry the failed send: the failed send kept the owner's choice staged.
    assert.equal(await option.getAttribute("aria-pressed"), "true", "failed send keeps the owner's choice staged");
    await desk.getByTestId("boring-decision-send-btn").click();
    await desk.getByTestId("boring-decision-send-now-btn").click();
    await card.waitFor({ state: "detached" });
    assert.deepEqual(answers, [[{ id: "d3", choice: "alt:1" }], [{ id: "d3", choice: "alt:1" }]]);
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-decide-open"]')?.textContent?.includes("3"));
    assert.match(await page.getByTestId("one-decide-count").innerText(), /^3 asks need you$/);

    showQueue = true;
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.reload();
    await decideBtn.waitFor();
    await decideBtn.click();
    await desk.waitFor();
    await desk.getByText(action.ask).waitFor();
    await desk.getByText(proposal.ask).waitFor();
    assert.match(await page.getByTestId("one-decide-count").innerText(), /^14 asks need you$/);
    // Non-counted sections (Waiting in chat, Blocked work, Stopped agents) also carry data-ask-id for Build tile jumps.
    const askCards = desk.locator('[data-ask-id]:not([data-row-type="waiting-in-chat"]):not([data-row-type="blocked"]):not(.boring-decision-stopped-link)');
    assert.equal(await askCards.count(), 14, "Decide card count matches Decide count");
    const choices = desk.locator('[data-ask-id="four-options"] .boring-decision-choices');
    const buttons = await choices.getByRole("button").evaluateAll(elements => elements.map(element => {
      const { width, height, top } = element.getBoundingClientRect();
      return { width, height, top };
    }));
    assert.equal(buttons.length, 4);
    for (const button of buttons) {
      assert.ok(button.width >= 60 && button.height >= 24, JSON.stringify(button));
    }
    assert.ok(await choices.evaluate(element => element.scrollWidth <= element.clientWidth), "choices do not overflow horizontally");
    const single = desk.locator('[data-ask-id="same-lean"]');
    assert.equal(await single.locator(".boring-decision-choices button").count(), 2);
    await single.getByRole("button", { name: "Not that" }).waitFor({ timeout: 3000 });
    assert.equal(await desk.locator('[data-ask-id="blank-lean"] .suggested').count(), 0);
  });
});
