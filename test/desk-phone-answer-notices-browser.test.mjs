// idea-3541 (3): Phone answer notices (390x844 and 320 wide) have 44px Close targets,
// a count + scroll cue when stacked notices overflow without squeezing chat, and keep keyboard focus on close.
// Desktop look stays as it is.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const ask = (id, text = `Ask ${id}?`) => ({ id, squad: "vibesquad", lane: "desk", ask: text, kind: "answer", decides: "Sets things.", ts: Date.now() });
const LONG = "Overview, with the release notes folded under it and the credits after them, so the owner can read the whole change list without opening a second tab or scrolling the rail";
const DESK = "/?demo=1&riff=1&calm=1&team=vibesquad&view=decisions";

async function openStackedNotices(t, { width, height, phone }, body) {
  const items = ["b1", "b2", "b3"].map(id => ask(id, `Stacked ask ${id} about the release order and the credits line?`));
  const state = { items, posts: [] };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", r => r.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: state.items } })],
        ["**/__vibesquad/decisions/answer", r => {
          const req = r.request().postDataJSON();
          state.posts.push(req);
          const ids = new Set(req.answers.map(a => a.id));
          state.items = state.items.filter(i => !ids.has(i.id));
          return r.fulfill({ json: { ok: true, results: req.answers.map(a => ({ id: a.id, choice: a.choice, status: "delivered" })) } });
        }],
      ],
      url: baseUrl + DESK,
      contextOptions: { viewport: { width, height }, hasTouch: phone, isMobile: phone },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
    });
    if (phone) await page.locator("button", { hasText: /^Needs you/ }).first().click();
    await page.locator('[data-testid="boring-decision-input-b1"]:visible').first().waitFor({ timeout: 8000 });
    const fold = page.locator('[data-testid="boring-decision-deferred"]:visible').first();
    if (await fold.count() && !(await fold.evaluate(d => d.open))) await fold.locator("summary").click();
    for (const it of items) {
      await page.locator(`[data-testid="boring-decision-input-${it.id}"]:visible`).first().fill(`${LONG} (${it.id})`);
    }
    state.items = [];
    if (phone) {
      await page.locator("button", { hasText: /^Chat$/ }).first().click();
      await page.waitForTimeout(100);
      await page.locator("button", { hasText: /^Needs you/ }).first().click();
    } else {
      await page.getByRole("button", { name: "Home", exact: true }).first().click();
      await page.waitForFunction(() => !location.search.includes("view=decisions"), null, { timeout: 5000 });
      await page.getByRole("button", { name: /^Decide/ }).first().click();
    }
    await page.locator('[data-testid="answer-notice-gone:b3"]').waitFor({ timeout: 8000 });
    await body(page, state);
  });
}

for (const vp of [
  { width: 390, height: 844, label: "390x844" },
  { width: 320, height: 844, label: "320x844" },
]) {
  test(`phone ${vp.label}: notice Close buttons are >=44px, stacked dock shows count/scroll cue, and closing last notice keeps focus`, { skip, timeout: 120_000 }, async t => {
    await openStackedNotices(t, { width: vp.width, height: vp.height, phone: true }, async page => {
      // Decide page (Needs you tab) Close / Discard draft target size.
      const pageBtn = await page.locator('[data-testid="answer-notice-gone:b1"] button').boundingBox();
      assert.ok(pageBtn && pageBtn.height >= 44, `page notice button height ${pageBtn?.height}px < 44px`);

      // Switch to Chat tab so AnswerNoticeDock mounts.
      await page.locator("button", { hasText: /^Chat$/ }).first().click();
      const dock = page.getByTestId("answer-notice-dock");
      await dock.waitFor({ timeout: 5000 });
      await page.waitForTimeout(150);

      const m = await page.evaluate(() => {
        const dock = document.querySelector('[data-testid="answer-notice-dock"]');
        const head = dock?.querySelector('[data-testid="answer-notice-count"]');
        const firstLi = dock?.querySelector("li");
        const btn = firstLi?.querySelector("button");
        const dr = dock?.getBoundingClientRect();
        const br = btn?.getBoundingClientRect();
        const hr = head?.getBoundingClientRect();
        const chat = document.querySelector(".shell-v2-phone-chat-content");
        const cr = chat?.getBoundingClientRect();
        return {
          vw: innerWidth,
          sw: document.documentElement.scrollWidth,
          btnH: br?.height ?? 0,
          btnW: br?.width ?? 0,
          dockH: dr?.height ?? 0,
          dockScrollH: dock?.scrollHeight ?? 0,
          dockClientH: dock?.clientHeight ?? 0,
          chatH: cr?.height ?? 0,
          headText: head && hr && hr.height > 0 ? head.textContent?.trim() ?? "" : "",
          firstLiBottom: firstLi ? firstLi.getBoundingClientRect().bottom : 0,
          btnBottom: br?.bottom ?? 0,
          dockTop: dr?.top ?? 0,
          dockBottom: dr?.bottom ?? 0,
        };
      });

      assert.ok(m.sw <= m.vw, `no horizontal overflow: ${m.sw} > ${m.vw}`);
      assert.ok(m.btnH >= 44, `dock notice Close button height ${m.btnH}px < 44px`);
      assert.ok(m.btnW >= 44, `dock notice Close button width ${m.btnW}px < 44px`);
      assert.ok(m.headText.includes("3"), `dock shows visible notice count (got ${JSON.stringify(m.headText)})`);
      if (m.dockScrollH > m.dockClientH + 1) {
        assert.match(m.headText, /scroll/i, `overflowing dock shows scroll cue (got ${JSON.stringify(m.headText)})`);
      }
      assert.ok(m.btnBottom <= m.dockBottom + 1, `first notice Close button fits inside dock (${m.btnBottom} <= ${m.dockBottom})`);

      // Closing all three notices via keyboard keeps focus inside the app (never BODY).
      for (let i = 0; i < 3; i++) {
        const btn = dock.locator("li button").first();
        await btn.focus();
        await page.keyboard.press("Enter");
        await page.waitForTimeout(80);
      }
      await dock.waitFor({ state: "detached", timeout: 3000 });
      const active = await page.evaluate(() => ({
        tag: document.activeElement?.tagName ?? "",
        testId: document.activeElement?.getAttribute("data-testid") ?? "",
        ariaLabel: document.activeElement?.getAttribute("aria-label") ?? "",
        text: document.activeElement?.textContent?.trim() ?? "",
        role: document.activeElement?.getAttribute("role") ?? "",
      }));
      assert.notEqual(active.tag, "BODY", `closing the last notice must not drop focus to BODY (got ${JSON.stringify(active)})`);
      assert.notEqual(active.testId, "phone-cockpit", `closing the last notice must not focus bare phone-cockpit (got ${JSON.stringify(active)})`);
      assert.ok(!["INPUT", "TEXTAREA"].includes(active.tag), `closing the last notice must not open keyboard (got ${JSON.stringify(active)})`);
      assert.ok(active.ariaLabel || active.text, `focus target must be labelled (got ${JSON.stringify(active)})`);
    });
  });
}

test("desktop 1440x900: notice Close buttons and dock stay unchanged", { skip, timeout: 120_000 }, async t => {
  await openStackedNotices(t, { width: 1440, height: 900, phone: false }, async page => {
    await page.getByRole("button", { name: "Home", exact: true }).first().click();
    const dock = page.getByTestId("answer-notice-dock");
    await dock.waitFor({ timeout: 5000 });
    await page.waitForTimeout(150);
    const m = await page.evaluate(() => {
      const dock = document.querySelector('[data-testid="answer-notice-dock"]');
      const head = dock?.querySelector('[data-testid="answer-notice-count"]');
      const btn = dock?.querySelector("li button");
      return {
        btnH: btn ? Math.round(btn.getBoundingClientRect().height) : 0,
        headVisible: Boolean(head && getComputedStyle(head).display !== "none" && head.getBoundingClientRect().height > 0),
        dockH: dock ? Math.round(dock.getBoundingClientRect().height) : 0,
      };
    });
    assert.equal(m.btnH, 26, `desktop Close button stays 26px (got ${m.btnH}px)`);
    assert.equal(m.headVisible, false, "desktop dock does not show phone-only count header");
  });
});
