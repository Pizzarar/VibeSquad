// idea-3424 part 1 (desk-answer-store): the shared answer store in a real browser, POSTs stubbed (no live server).
// Keyboard Send focuses Undo, focus returns to the bar, closing the Decide page mid-countdown sends once and confirms it,
// and a typed draft whose ask leaves the feed is shown with its text. Set DESK_ANSWER_SHOTS=<dir> to save screenshots.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const SHOTS = process.env.DESK_ANSWER_SHOTS || "";
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const ask = (id, text = `Ask ${id}?`) => ({ id, squad: "vibesquad", lane: "desk", ask: text, kind: "answer", decides: "Sets things.", ts: Date.now() });
const DESK = "/?demo=1&riff=1&calm=1&team=vibesquad&view=decisions";

/** One page on the Decision Desk with a mutable feed; `posts` collects every answer POST. */
async function visit(t, items, body, width = 1440) {
  const state = { items, posts: [] };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: state.items } })],
        ["**/__vibesquad/decisions/answer", route => {
          const req = route.request().postDataJSON();
          state.posts.push(req);
          const ids = new Set(req.answers.map(a => a.id));
          state.items = state.items.filter(i => !ids.has(i.id));
          return route.fulfill({ json: { ok: true, results: req.answers.map(a => ({ id: a.id, choice: a.choice, status: "delivered" })) } });
        }],
      ],
      url: baseUrl + DESK,
      contextOptions: { viewport: { width, height: 900 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
    });
    await body(page, state);
  });
}
const activeTestId = page => page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.tagName);
const waitActive = (page, id, timeout = 9000) => page.waitForFunction(want => document.activeElement?.getAttribute("data-testid") === want, id, { timeout });
async function typeAnswer(page, id, text) {
  const input = page.locator(`[data-testid="boring-decision-input-${id}"]`).first();
  await input.waitFor();
  await input.fill(text);
}
async function keyboardSend(page) {
  const send = page.getByTestId("boring-decision-send-btn").first();
  await send.focus();
  await page.keyboard.press("Enter");
}
async function noOverflow(page, label) {
  const { sw, iw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
  assert.ok(sw <= iw, `${label}: page scrollWidth ${sw} > ${iw}`);
  for (const box of await page.locator('[data-testid="answer-notices"] > li').evaluateAll(els => els.map(e => e.getBoundingClientRect().toJSON()))) {
    assert.ok(box.left >= 0 && box.right <= (await page.evaluate(() => window.innerWidth)), `${label}: a notice leaves the screen`);
  }
}
async function shots(page, name) {
  for (const width of [320, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(100);
    await noOverflow(page, `${name} @${width}`);
    const shown = page.locator('[data-testid="answer-notices"] > li');
    await shown.first().waitFor({ timeout: 5000 });
    assert.ok(await shown.first().isVisible(), `${name} @${width}: the notice is on screen`);
    for (const theme of ["light", "dark"]) {
      await page.evaluate(th => { document.documentElement.dataset.theme = th; }, theme);
      await page.waitForTimeout(50);
      const notices = page.locator('[data-testid="answer-notices"]').first();
      if (SHOTS) {
        if (await notices.count()) await notices.scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(SHOTS, `${name}-${width}-${theme}.png`) });
      }
    }
  }
}

test("keyboard Send focuses Undo; when the window ends focus is on the bar", { skip, timeout: 120_000 }, async t => {
  await visit(t, [ask("a1", "Ship the desk change tonight?")], async (page, state) => {
    await typeAnswer(page, "a1", "Ship it");
    await keyboardSend(page);
    await waitActive(page, "boring-decision-undo-btn", 3000);
    assert.equal(state.posts.length, 0, "nothing goes out inside the undo window");
    await waitActive(page, "boring-decision-bar-status", 9000);
    assert.equal(state.posts.length, 1);
    await page.getByTestId("boring-decision-banner").getByText(/Sent 1 answer/).waitFor();
    assert.equal((await page.getByTestId("boring-decision-send-btn").first().innerText()).trim(), "Send", "m4");
  });
});

test("Undo returns focus to Send, and nothing is sent", { skip, timeout: 120_000 }, async t => {
  await visit(t, [ask("a2")], async (page, state) => {
    await typeAnswer(page, "a2", "Hold");
    await keyboardSend(page);
    await waitActive(page, "boring-decision-undo-btn", 3000);
    await page.keyboard.press("Enter");
    await waitActive(page, "boring-decision-send-btn", 3000);
    await page.waitForTimeout(5600);
    assert.equal(state.posts.length, 0);
    assert.equal(await activeTestId(page), "boring-decision-send-btn");
  });
});

test("leaving Decide during the countdown sends once and the Sent notice stays on screen", { skip, timeout: 120_000 }, async t => {
  await visit(t, [ask("a3", "Name the overview tab?")], async (page, state) => {
    await typeAnswer(page, "a3", "Overview");
    await keyboardSend(page);
    await waitActive(page, "boring-decision-undo-btn", 3000);
    await page.getByRole("button", { name: "Home", exact: true }).first().click();
    await page.waitForFunction(() => !location.search.includes("view=decisions"), null, { timeout: 5000 });
    const notice = page.locator('[data-testid="answer-notice-sent:a3"]');
    await notice.waitFor({ timeout: 5000 });
    assert.match(await notice.innerText(), /Sent 1 answer: Name the overview tab\? · reply "Overview"/);
    assert.equal(state.posts.length, 1, "sent exactly once");
    await page.waitForTimeout(5600);
    assert.equal(state.posts.length, 1, "the undo timer never sends it again");
    assert.equal(await notice.isVisible(), true, "still visible after the panel closed");
    await shots(page, "sent-after-close");
    await notice.getByRole("button", { name: /^Close/ }).click();
    assert.equal(await notice.count(), 0);
  });
});

test("a typed draft whose ask leaves the feed is shown with its text; it is back when the ask returns", { skip, timeout: 120_000 }, async t => {
  const item = ask("a4", "Pick the release name?");
  await visit(t, [item], async (page, state) => {
    await typeAnswer(page, "a4", "Scarab Spring");
    state.items = [];
    // Leave and come back: the desk reloads the feed on mount (no wait for the 15 s poll).
    await page.getByRole("button", { name: "Home", exact: true }).first().click();
    await page.waitForFunction(() => !location.search.includes("view=decisions"), null, { timeout: 5000 });
    await page.getByRole("button", { name: /^Decide/ }).first().click();
    const notice = page.locator('[data-testid="answer-notice-gone:a4"]');
    await notice.waitFor({ timeout: 8000 });
    const text = await notice.innerText();
    assert.match(text, /No longer open, your draft is kept here: Pick the release name\? · reply "Scarab Spring"/);
    assert.doesNotMatch(text, /already answered/);
    // The ask comes back: leave Decide and open it again (in-app; drafts live in memory).
    state.items = [item];
    await page.getByRole("button", { name: "Home", exact: true }).first().click();
    await page.waitForFunction(() => !location.search.includes("view=decisions"), null, { timeout: 5000 });
    await page.getByRole("button", { name: /^Decide/ }).first().click();
    const input = page.locator('[data-testid="boring-decision-input-a4"]').first();
    await input.waitFor({ timeout: 8000 });
    assert.equal(await input.inputValue(), "Scarab Spring", "the draft is back with the ask");
    await notice.waitFor({ state: "detached", timeout: 5000 });
    // Leave once more so the notice is up for the shots.
    state.items = [];
    await page.getByRole("button", { name: "Home", exact: true }).first().click();
    await page.waitForFunction(() => !location.search.includes("view=decisions"), null, { timeout: 5000 });
    await page.getByRole("button", { name: /^Decide/ }).first().click();
    await notice.waitFor({ timeout: 8000 });
    await shots(page, "gone-draft");
    assert.equal(state.posts.length, 0);
  });
});
