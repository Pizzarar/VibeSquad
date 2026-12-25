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
async function visit(t, items, body, width = 1440, { shell = "v2" } = {}) {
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
      initScript: shell === "v2" ? 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")' : 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.removeItem("vs.shell")',
    });
    await body(page, state);
  });
}
const activeTestId = page => page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.tagName);
const waitActive = (page, id, timeout = 9000) => page.waitForFunction(want => document.activeElement?.getAttribute("data-testid") === want, id, { timeout });
async function typeAnswer(page, id, text) {
  const input = page.locator(`[data-testid="boring-decision-input-${id}"]:visible`).first();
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
/** The dock is an in-flow strip: it never covers an input, the chat composer (and its Send buttons), the phone tabs or the
 *  right rail; it stays inside the screen, its height is capped (the list scrolls), and the first notice with its Close
 *  is fully on screen. */
async function dockClear(page, label) {
  const m = await page.evaluate(() => {
    const box = e => { if (!e || !e.getClientRects().length) return null; const r = e.getBoundingClientRect(); return r.width && r.height ? r.toJSON() : null; };
    const dock = document.querySelector('[data-testid="answer-notice-dock"]');
    const obstacles = [...document.querySelectorAll('footer.composer, textarea, input:not([type="hidden"]), [contenteditable="true"], nav.shell-v2-phone-tabs, [data-testid="shell-v2-right-stack"]')]
      .filter(e => !dock?.contains(e)).map(e => ({ what: e.tagName + "." + e.className, box: box(e) })).filter(o => o.box);
    const cs = dock ? getComputedStyle(dock) : null;
    const first = dock?.querySelector("li");
    return { dock: box(dock), first: box(first), close: box(first?.querySelector("button")), obstacles, vw: innerWidth, vh: innerHeight,
      rem: parseFloat(getComputedStyle(document.documentElement).fontSize), position: cs?.position,
      scrollH: dock?.scrollHeight ?? 0, clientH: dock?.clientHeight ?? 0, overflowY: cs?.overflowY, composers: obstacles.filter(o => o.what.startsWith("FOOTER")).length };
  });
  assert.ok(m.dock, `${label}: the dock is shown`);
  assert.ok(m.composers > 0, `${label}: a chat composer is on screen to check against`);
  assert.ok(m.position !== "fixed" && m.position !== "absolute" && m.position !== "sticky", `${label}: the dock is in the page flow (position ${m.position})`);
  const d = m.dock;
  for (const o of m.obstacles) {
    const hit = d.left < o.box.right && o.box.left < d.right && d.top < o.box.bottom && o.box.top < d.bottom;
    assert.ok(!hit, `${label}: the dock covers ${o.what} ${JSON.stringify(o.box)} (dock ${JSON.stringify(d)})`);
  }
  assert.ok(d.left >= 0 && d.right <= m.vw && d.top >= 0 && d.bottom <= m.vh, `${label}: the dock leaves the screen ${JSON.stringify(d)}`);
  assert.ok(d.height <= Math.max(m.vh * 0.4, 10 * m.rem) + 1, `${label}: the dock height is capped (${d.height})`);
  assert.ok(m.first && m.close, `${label}: the first notice and its Close are shown`);
  for (const [what, b] of [["first notice", m.first], ["its Close", m.close]]) {
    assert.ok(b.top >= d.top - 0.5 && b.bottom <= d.bottom + 0.5 && b.bottom <= m.vh, `${label}: ${what} is cut off ${JSON.stringify(b)} (dock ${JSON.stringify(d)})`);
  }
  if (m.scrollH > m.clientH + 1) assert.equal(m.overflowY, "auto", `${label}: a capped dock scrolls`);
  return m;
}
/** Send one answer from the Decision Desk, then leave it during the undo window: the shell's dock shows the Sent notice. */
async function sendAndLeave(page, id, text) {
  await typeAnswer(page, id, text);
  await keyboardSend(page);
  await waitActive(page, "boring-decision-undo-btn", 3000);
  await page.getByRole("button", { name: "Home", exact: true }).first().click();
  await page.waitForFunction(() => !location.search.includes("view=decisions"), null, { timeout: 5000 });
  const notice = page.locator(`[data-testid="answer-notice-sent:${id}"]`);
  await notice.waitFor({ timeout: 5000 });
  return notice;
}
/** From Home, open the project's cockpit (in-app, so the in-memory notices survive). */
async function openCockpit(page) {
  await page.getByRole("button", { name: /^VibeSquad, / }).first().click();
  await page.locator('[data-testid="shell-v2-cockpit-grid"]').waitFor({ timeout: 8000 });
}
async function dockClearHome(page, label) {
  const m = await page.evaluate(() => {
    const box = e => { if (!e || !e.getClientRects().length) return null; const r = e.getBoundingClientRect(); return r.width && r.height ? r.toJSON() : null; };
    const dock = document.querySelector('[data-testid="answer-notice-dock"]');
    const obstacles = [...document.querySelectorAll('.phone-home-card, .phone-home-kpi, nav.shell-v2-phone-tabs')]
      .filter(e => !dock?.contains(e)).map(e => ({ what: e.tagName + "." + e.className, box: box(e) })).filter(o => o.box);
    const cs = dock ? getComputedStyle(dock) : null;
    const first = dock?.querySelector("li");
    return { dock: box(dock), first: box(first), close: box(first?.querySelector("button")), obstacles, vw: innerWidth, vh: innerHeight,
      position: cs?.position, cards: obstacles.filter(o => o.what.includes("phone-home-card")).length };
  });
  assert.ok(m.dock, `${label}: the dock is shown`);
  assert.ok(m.position !== "fixed" && m.position !== "absolute" && m.position !== "sticky", `${label}: the dock is in the page flow (position ${m.position})`);
  const d = m.dock;
  for (const o of m.obstacles) {
    const hit = d.left < o.box.right && o.box.left < d.right && d.top < o.box.bottom && o.box.top < d.bottom;
    assert.ok(!hit, `${label}: the dock covers ${o.what} ${JSON.stringify(o.box)} (dock ${JSON.stringify(d)})`);
  }
  assert.ok(d.left >= 0 && d.right <= m.vw && d.top >= 0 && d.bottom <= m.vh, `${label}: the dock leaves the screen ${JSON.stringify(d)}`);
  assert.ok(m.first && m.close, `${label}: the first notice and its Close are shown`);
  return m;
}
async function shots(page, name, { dock = false } = {}) {
  for (const width of [320, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(100);
    await noOverflow(page, `${name} @${width}`);
    const shown = page.locator('[data-testid="answer-notices"] > li');
    await shown.first().waitFor({ timeout: 5000 });
    assert.ok(await shown.first().isVisible(), `${name} @${width}: the notice is on screen`);
    if (dock) {
      await page.waitForTimeout(150);
      if (width === 320 && await page.locator("nav.shell-v2-phone-tabs").count()) {
        await page.locator("#shell-v2-phone-tab-home").waitFor();
        await page.getByTestId("phone-home").waitFor();
        await dockClearHome(page, `${name} Home @320`);
        await page.locator("#shell-v2-phone-tab-chat").click();
        await page.locator("footer.composer").first().waitFor({ timeout: 5000 });
        await page.waitForTimeout(100);
      }
      await dockClear(page, `${name} @${width}`);
    }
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

const LONG = "Overview, with the release notes folded under it and the credits after them, so the owner can read the whole change list without opening a second tab or scrolling the rail";
// The Promise track left the shell (idea-3140), so the workspace and its notice are ~900px wide at 1440: a longer answer keeps this a several-line notice.
const LONGER = LONG + ", and the Hub can schedule the next batch from the same notice before the weekend sync starts for every lane";
test("leaving Decide during the countdown sends once and the Sent notice stays on screen, clear of the chat composer", { skip, timeout: 120_000 }, async t => {
  await visit(t, [ask("a3", "Name the overview tab?")], async (page, state) => {
    const notice = await sendAndLeave(page, "a3", LONGER);
    assert.match(await notice.innerText(), /Sent 1 answer: Name the overview tab\? · reply "Overview, with the release notes/);
    assert.equal(state.posts.length, 1, "sent exactly once");
    await page.waitForTimeout(5600);
    assert.equal(state.posts.length, 1, "the undo timer never sends it again");
    assert.equal(await notice.isVisible(), true, "still visible after the panel closed");
    const lines = await notice.locator(".boring-decision-notice-text").evaluate(e => Math.round(e.getBoundingClientRect().height / parseFloat(getComputedStyle(e).lineHeight)));
    assert.ok(lines >= 3, `the long notice wraps to 3+ lines (got ${lines})`);
    await shots(page, "sent-after-close", { dock: true });
    // The right rail minimized: the strip keeps its place and still clears the composer.
    await page.setViewportSize({ width: 1440, height: 900 });
    const minimize = page.getByRole("button", { name: /^Minimize chat/ }).first();
    assert.equal(await minimize.count(), 1, "the chat rail can be minimized here");
    {
      await minimize.click();
      await page.waitForTimeout(150);
      await dockClear(page, "rail minimized @1440");
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; }); // shots() leaves the last theme (dark) on
      if (SHOTS) await page.screenshot({ path: join(SHOTS, "sent-after-close-1440-light-rail-minimized.png") });
    }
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
    assert.match(text, /No longer open, your draft is saved and comes back if the ask reopens: Pick the release name\? · reply "Scarab Spring"/);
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

test("three notices stack in the dock, capped and scrolling, clear of the composer at 320, 1440 and 1920", { skip, timeout: 120_000 }, async t => {
  const items = ["b1", "b2", "b3"].map(id => ask(id, `Stacked ask ${id} about the release order and the credits line?`));
  await visit(t, items, async (page, state) => {
    await page.locator('[data-testid="boring-decision-input-b1"]:visible').first().waitFor();
    // One creative ask shows; the rest wait in the Deferred fold: open it to type in each.
    const fold = page.locator('[data-testid="boring-decision-deferred"]:visible').first();
    if (await fold.count() && !(await fold.evaluate(d => d.open))) await fold.locator("summary").click();
    for (const it of items) await typeAnswer(page, it.id, `${LONG} (${it.id})`);
    state.items = [];
    await page.getByRole("button", { name: "Home", exact: true }).first().click();
    await page.waitForFunction(() => !location.search.includes("view=decisions"), null, { timeout: 5000 });
    const home = await page.evaluate(() => location.pathname + location.search);
    await page.getByRole("button", { name: /^Decide/ }).first().click();
    await page.locator('[data-testid="answer-notice-gone:b3"]').waitFor({ timeout: 8000 });
    // Leave Decide with focus on the page body (Back, not a button that keeps focus): no answer surface is mounted, so
    // the shell's dock lists them. They were already shown on Decide, so the dock mounting does not take focus or scroll.
    await page.evaluate(url => {
      document.activeElement?.blur?.();
      history.pushState(null, "", url);
      dispatchEvent(new PopStateEvent("popstate"));
    }, home);
    await page.waitForFunction(() => !location.search.includes("view=decisions"), null, { timeout: 5000 });
    const dock = page.getByTestId("answer-notice-dock");
    await dock.waitFor({ timeout: 5000 });
    assert.equal(await dock.locator("li").count(), 3);
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute("data-notice-key") ?? false), false, "notices already shown on Decide are not revealed again by the dock");
    await shots(page, "dock-stacked", { dock: true });
    assert.equal(state.posts.length, 0);
  });
});

test("cockpit: the dock clears the chat rail at its default width and after the rail is dragged wider or narrower", { skip, timeout: 120_000 }, async t => {
  await visit(t, [ask("c1", "Name the overview tab?")], async (page, state) => {
    await sendAndLeave(page, "c1", LONG);
    await openCockpit(page);
    await page.getByTestId("answer-notice-dock").waitFor({ timeout: 5000 });
    await noOverflow(page, "cockpit @1440");
    await dockClear(page, "cockpit default rail @1440");
    const splitter = page.getByRole("separator", { name: "Overlord chat width" });
    await splitter.waitFor({ timeout: 5000 });
    for (const dx of [-240, 360]) {
      const before = Number(await splitter.getAttribute("aria-valuenow"));
      const h = await splitter.boundingBox();
      await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
      await page.mouse.down();
      await page.mouse.move(h.x + h.width / 2 + dx / 2, h.y + h.height / 2, { steps: 4 });
      await page.mouse.move(h.x + h.width / 2 + dx, h.y + h.height / 2, { steps: 4 });
      await page.mouse.up();
      await page.waitForFunction(b => Number(document.querySelector('[aria-label="Overlord chat width"]')?.getAttribute("aria-valuenow")) !== b, before, { timeout: 3000 });
      const after = Number(await splitter.getAttribute("aria-valuenow"));
      assert.notEqual(after, before, `the drag by ${dx}px changed the rail width`);
      await page.waitForTimeout(100);
      await noOverflow(page, `cockpit rail ${after}px`);
      await dockClear(page, `cockpit rail dragged to ${after}px @1440`);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, `cockpit-rail-${dx < 0 ? "wide" : "narrow"}-1440-light.png`) });
    }
    assert.equal(state.posts.length, 1);
  });
});

test("short window (1440x500): the full first notice and its Close stay on screen, in the plain shell and the cockpit", { skip, timeout: 120_000 }, async t => {
  await visit(t, [ask("s1", "Name the overview tab?")], async (page, state) => {
    await sendAndLeave(page, "s1", LONG);
    await page.setViewportSize({ width: 1440, height: 500 });
    await page.waitForTimeout(150);
    await noOverflow(page, "short @1440x500");
    await dockClear(page, "short plain shell @1440x500");
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "short-1440x500-plain.png") });
    await openCockpit(page);
    await page.waitForTimeout(150);
    await noOverflow(page, "short cockpit @1440x500");
    await dockClear(page, "short cockpit @1440x500");
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "short-1440x500-cockpit.png") });
    await page.locator('[data-testid="answer-notice-sent:s1"]').getByRole("button", { name: /^Close/ }).click();
    await page.getByTestId("answer-notice-dock").waitFor({ state: "detached", timeout: 3000 });
    assert.equal(state.posts.length, 1);
  });
});

// ---- desk183 (idea-3424 round 2): code M1, UX majors 1-2, minor 2 ---------------------------------------------------
const yn = (id, text) => ({ ...ask(id, text), kind: "yesno", lean: "Ship it", alts: ["Hold"] });
const inViewport = loc => loc.evaluate(e => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.height > 0; });

test("classic shell (no vs.shell=v2): send, go Home in the countdown, the dock shows the Sent notice", { skip, timeout: 120_000 }, async t => {
  await visit(t, [ask("k1", "Classic ask?")], async (page, state) => {
    assert.equal(await page.evaluate(() => localStorage.getItem("vs.shell")), null, "the classic shell");
    const notice = await sendAndLeave(page, "k1", "my typed classic answer");
    const dock = page.getByTestId("answer-notice-dock");
    await dock.waitFor({ timeout: 5000 });
    assert.ok(await dock.locator('[data-testid="answer-notice-sent:k1"]').count(), "the notice is in the classic shell's dock");
    assert.match(await notice.innerText(), /Sent 1 answer: Classic ask\? · reply "my typed classic answer"/);
    assert.equal(state.posts.length, 1);
    for (const theme of ["light", "dark"]) {
      await page.evaluate(th => { document.documentElement.dataset.theme = th; }, theme);
      await page.waitForTimeout(80);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, `classic-dock-1440-${theme}.png`) });
    }
  }, 1440, { shell: "classic" });
});

const LONG_ASK = "Name the overview tab, the credits line, and the release order for the whole weekend so nothing is misread by anybody who skims the list?";
for (const width of [1440, 1920]) {
  test(`a long ask keeps its text, reply box and action button inside the One Decide card @${width}`, { skip, timeout: 120_000 }, async t => {
    await visit(t, [yn("j1", "Ship the desk change tonight?"), ask("j2", LONG_ASK), yn("j3", "Keep the old rail link?")], async page => {
      const card = page.getByTestId("boring-decision-card-j2");
      await card.waitFor({ timeout: 8000 });
      await card.scrollIntoViewIfNeeded();
      const m = await card.evaluate(el => {
        const c = el.getBoundingClientRect();
        const b = el.querySelector('[data-testid="boring-decision-dismiss-j2"]').getBoundingClientRect();
        const a = el.querySelector(".boring-decision-ask");
        return { c: c.toJSON(), b: b.toJSON(), askW: a.getBoundingClientRect().width, clipped: a.scrollWidth > a.clientWidth };
      });
      assert.ok(m.b.left >= m.c.left - 0.5 && m.b.right <= m.c.right + 0.5 && m.b.width > 0, `the action button ${JSON.stringify(m.b)} stays in the card ${JSON.stringify(m.c)}`);
      assert.ok(m.askW <= m.c.width + 0.5, `the ask (${m.askW}px) fits the card (${m.c.width}px)`);
      assert.ok(await page.getByTestId("boring-decision-dismiss-j2").isVisible());
      // UX minor 3: the reply box for the same ask is wide enough to read (Dismiss wraps under it if tight).
      const box = page.locator('[data-testid="boring-decision-input-j2"]:visible').first();
      const bw = await box.evaluate(e => ({ w: e.getBoundingClientRect().width, row: e.parentElement.getBoundingClientRect().width }));
      assert.ok(bw.w >= Math.min(150, bw.row - 1), `the reply box is ${bw.w}px in a ${bw.row}px row`);
      for (const theme of ["light", "dark"]) {
        await page.evaluate(th => { document.documentElement.dataset.theme = th; }, theme);
        await page.waitForTimeout(80);
        if (SHOTS) {
          const c = m.c;
          await page.screenshot({ path: join(SHOTS, `jump-long-ask-${width}-${theme}.png`), clip: { x: Math.max(0, c.x - 8), y: Math.max(0, c.y - 40), width: Math.min(c.width + 16, width), height: 220 } });
        }
      }
    }, width);
  });
}

test("an ask closes while typing in it: the notice is scrolled into view and focused; typing elsewhere, nothing moves", { skip, timeout: 120_000 }, async t => {
  await visit(t, [yn("g1", "Ship the desk change tonight?"), ask("g2", "Name the overview tab?"), ask("g3", "Pick the release name?")], async (page, state) => {
    await typeAnswer(page, "g2", "Overview, then the credits");
    await page.locator('[data-testid="boring-decision-input-g2"]:visible').first().focus();
    state.items = state.items.filter(i => i.id !== "g2");
    const notice = page.locator('[data-testid="answer-notice-gone:g2"]').first();
    await notice.waitFor({ timeout: 20_000 }); // the desk's 15 s feed poll
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "answer-notice-gone:g2", null, { timeout: 3000 });
    assert.ok(await inViewport(notice), "the notice is on screen");
    for (const theme of ["light", "dark"]) {
      await page.evaluate(th => { document.documentElement.dataset.theme = th; }, theme);
      await page.waitForTimeout(80);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, `gone-revealed-1440-${theme}.png`) });
    }
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    // Minor 2: Discard draft by keyboard keeps focus on the page (not BODY).
    await notice.getByRole("button", { name: /^Discard draft/ }).focus();
    await page.keyboard.press("Enter");
    await notice.waitFor({ state: "detached", timeout: 3000 });
    await page.waitForTimeout(50);
    assert.notEqual(await activeTestId(page), "BODY", "closing the notice by keyboard keeps focus on the page");
    // Typing in another ask while one closes: focus and scroll stay put.
    await typeAnswer(page, "g3", "Scarab Spring");
    const other = page.locator('[data-testid="boring-decision-input-g1"]:visible').first();
    await other.focus();
    await page.keyboard.type("note");
    // Every element before the ask closes (including containers starting at scrollTop 0): after it, each may only stay
    // where it was, or be pulled back by the browser clamping to its new (shorter) max scroll when the closed card leaves.
    // Also flag any newly added element with scrollTop > 0. Anything else is the page moving under the owner.
    await page.evaluate(() => {
      const seen = new Map();
      for (const e of [document.scrollingElement, ...document.querySelectorAll("*")]) {
        if (e) seen.set(e, e.scrollTop);
      }
      window.__scrolled = seen;
    });
    const boxTop = await other.evaluate(e => e.getBoundingClientRect().top);
    state.items = state.items.filter(i => i.id !== "g3");
    await page.locator('[data-testid="answer-notice-gone:g3"]').first().waitFor({ timeout: 20_000 });
    await page.waitForTimeout(100);
    assert.equal(await activeTestId(page), "boring-decision-input-g1", "focus stays in the box the owner is typing in");
    const moved = await page.evaluate(() => {
      const desc = e => ({
        tag: e.tagName,
        id: e.id || undefined,
        testId: e.getAttribute?.("data-testid") || undefined,
        cls: typeof e.className === "string" && e.className ? e.className : undefined,
      });
      const out = [];
      const seen = window.__scrolled;
      for (const [e, was] of seen) {
        const now = e.scrollTop;
        const clamp = Math.max(0, Math.min(was, e.scrollHeight - e.clientHeight));
        if (Math.abs(now - was) > 1 && Math.abs(now - clamp) > 1) out.push({ ...desc(e), was, now, clamp });
      }
      for (const e of [document.scrollingElement, ...document.querySelectorAll("*")]) {
        if (e && !seen.has(e) && e.scrollTop > 1) out.push({ ...desc(e), was: 0, now: e.scrollTop, clamp: 0, added: true });
      }
      return out;
    });
    assert.deepEqual(moved, [], "nothing scrolled (beyond the browser clamping to a shorter page)");
    assert.ok(await inViewport(other), "the reply box the owner is typing in stays on screen");
    const boxNow = await other.evaluate(e => e.getBoundingClientRect().top);
    assert.ok(boxNow >= boxTop - 1, `the reply box did not jump up (${boxTop} -> ${boxNow})`);
    assert.equal(state.posts.length, 0);
  });
});

test("the bar message's Close by keyboard keeps focus on the bar, not BODY", { skip, timeout: 120_000 }, async t => {
  await visit(t, [ask("e1", "Ship the desk change tonight?")], async (page, state) => {
    await typeAnswer(page, "e1", "Ship it");
    await keyboardSend(page);
    await waitActive(page, "boring-decision-undo-btn", 3000);
    await page.getByTestId("boring-decision-send-now-btn").first().click();
    await page.getByTestId("boring-decision-banner").getByText(/Sent 1 answer/).waitFor({ timeout: 8000 });
    await page.getByTestId("boring-decision-banner-close").first().focus();
    await page.keyboard.press("Enter");
    await page.getByTestId("boring-decision-banner").waitFor({ state: "detached", timeout: 3000 });
    await page.waitForTimeout(50);
    const now = await activeTestId(page);
    assert.notEqual(now, "BODY");
    assert.equal(now, "boring-decision-bar-status");
    assert.equal(state.posts.length, 1);
  });
});

// ---- desk254: real browser tests for review items 1, 2, and 5 -------------------------------------------------------
test("review item 1 (browser): a stale poll resolving late after a send cannot bring an answered ask back", { skip, timeout: 120_000 }, async t => {
  const a1 = ask("br1", "Answered in browser?");
  const a2 = ask("br2", "Still open in browser?");
  const state = { items: [a1, a2], gets: 0, posts: [] };
  let releaseStale = null;
  let staleHeld = false;
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/decisions", async route => {
          state.gets++;
          if (state.gets === 2 && !staleHeld) {
            staleHeld = true;
            await new Promise(r => { releaseStale = r; });
            return route.fulfill({ json: { items: [a1, a2] } }).catch(() => {});
          }
          return route.fulfill({ json: { items: state.items } });
        }],
        ["**/__vibesquad/decisions/answer", route => {
          const req = route.request().postDataJSON();
          state.posts.push(req);
          const ids = new Set(req.answers.map(a => a.id));
          state.items = state.items.filter(i => !ids.has(i.id));
          return route.fulfill({ json: { ok: true, results: req.answers.map(a => ({ id: a.id, choice: a.choice, status: "delivered" })) } });
        }],
      ],
      url: baseUrl + DESK,
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
    });
    await page.getByTestId("boring-decision-card-br1").waitFor({ timeout: 8000 });
    await page.getByTestId("boring-decision-card-br2").waitFor({ state: "attached", timeout: 8000 });
    // Trigger a refresh GET that hangs with the old snapshot [a1, a2].
    await page.getByTestId("boring-decision-refresh").first().click();
    await page.waitForFunction(() => true);
    for (let i = 0; i < 40 && !releaseStale; i++) await page.waitForTimeout(25);
    assert.ok(releaseStale, "stale poll GET is in flight");
    // Send br1 while the stale poll is still hanging.
    await typeAnswer(page, "br1", "Ship it");
    await keyboardSend(page);
    await waitActive(page, "boring-decision-undo-btn", 3000);
    await page.getByTestId("boring-decision-send-now-btn").first().click();
    await page.getByTestId("boring-decision-card-br1").waitFor({ state: "detached", timeout: 8000 });
    assert.equal(state.posts.length, 1);
    assert.ok(state.gets >= 3, `expected fresh GET after send, got ${state.gets}`);
    // Now release the stale poll that would have returned [a1, a2].
    releaseStale();
    await page.waitForTimeout(300);
    assert.equal(await page.getByTestId("boring-decision-card-br1").count(), 0, "answered ask br1 must not come back");
    assert.equal(await page.getByTestId("boring-decision-card-br2").isVisible(), true, "still-open ask br2 stays visible");
  });
});

test("review item 2 (browser): closed-elsewhere rejection shows one readable gone notice and never says kept open below", { skip, timeout: 120_000 }, async t => {
  const item = yn("bc1", "Pick a color?");
  item.alts = ["Red", "Blue"];
  const state = { items: [item], posts: [] };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: state.items } })],
        ["**/__vibesquad/decisions/answer", route => {
          const req = route.request().postDataJSON();
          state.posts.push(req);
          state.items = []; // closed elsewhere
          return route.fulfill({ json: { ok: false, results: req.answers.map(a => ({ id: a.id, choice: a.choice, status: "rejected", error: "unknown or closed decision id" })) } });
        }],
      ],
      url: baseUrl + DESK,
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
    });
    const card = page.getByTestId("boring-decision-card-bc1");
    await card.waitFor({ timeout: 8000 });
    await card.getByRole("button", { name: /Blue/ }).click();
    await keyboardSend(page);
    await waitActive(page, "boring-decision-undo-btn", 3000);
    await page.getByTestId("boring-decision-send-now-btn").first().click();
    const notice = page.locator('[data-testid="answer-notice-gone:bc1"]').first();
    await notice.waitFor({ timeout: 8000 });
    const allNotices = await page.locator('[data-testid="answer-notices"] > li').allInnerTexts();
    assert.equal(allNotices.length, 1, `expected exactly 1 notice, got ${JSON.stringify(allNotices)}`);
    assert.match(allNotices[0], /No longer open, your draft is saved/);
    assert.match(allNotices[0], /Pick a color\?/);
    assert.match(allNotices[0], /· "Blue"/);
    assert.doesNotMatch(allNotices[0], /option 2/);
    assert.doesNotMatch(allNotices[0], /\balt:1\b/);
    assert.doesNotMatch(allNotices[0], /\bbc1\b/);
    const closeBtn = notice.getByRole("button", { name: /^Discard draft:/ });
    assert.equal((await closeBtn.innerText()).trim(), "Discard draft");
    const bannerText = await page.getByTestId("boring-decision-banner").innerText();
    assert.doesNotMatch(bannerText, /kept open below/i, "banner must not say kept open below for a gone card");
    assert.match(bannerText, /no longer open/i);
    assert.equal(state.posts.length, 1);
  });
});

test("review item 5 (browser): answer notice dock stays visible while a station panel is open without covering its controls at 1440x900", { skip, timeout: 120_000 }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const state = { items: [ask("st1", "Notice over station?")], posts: [] };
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
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
    });
    const notice = await sendAndLeave(page, "st1", "Keep visible");
    await page.getByTestId("answer-notice-dock").waitFor({ timeout: 5000 });
    // Open the Usage station panel while the dock is up.
    const usageTab = page.locator("#station-tab-usage");
    await usageTab.waitFor({ timeout: 8000 });
    await usageTab.click();
    const panel = page.getByTestId("shell-v2-station-panel");
    await panel.waitFor({ timeout: 8000 });
    await notice.waitFor({ state: "attached", timeout: 5000 });
    const checkDockWithPanel = (label) => page.evaluate((lbl) => {
      const dock = document.querySelector('[data-testid="answer-notice-dock"]');
      const panelEl = document.querySelector('[data-testid="shell-v2-station-panel"]');
      const dockBox = dock?.getBoundingClientRect().toJSON() ?? null;
      const dockDisplay = dock ? getComputedStyle(dock).display : "missing";
      const controls = [...(panelEl?.querySelectorAll("button, input, select, textarea, a, [role='button']") ?? [])]
        .map(el => ({ text: (el.textContent || el.getAttribute("aria-label") || el.tagName).trim(), box: el.getBoundingClientRect().toJSON() }))
        .filter(c => c.box.width > 0 && c.box.height > 0);
      const overlaps = dockBox
        ? controls.filter(c => dockBox.left < c.box.right && c.box.left < dockBox.right && dockBox.top < c.box.bottom && c.box.top < dockBox.bottom)
        : [];
      return {
        lbl,
        directChild: Boolean(panelEl && panelEl.parentElement?.classList.contains("boring-main")),
        dockDisplay,
        dockBox,
        overlaps,
        vw: innerWidth,
        vh: innerHeight,
        sw: document.documentElement.scrollWidth,
      };
    }, label);
    // 1. Workspace layout with Usage station panel open.
    const ws = await checkDockWithPanel("workspace");
    assert.notEqual(ws.dockDisplay, "none", "answer notice dock visible with workspace station panel");
    assert.ok(ws.dockBox && ws.dockBox.height > 0 && ws.dockBox.bottom <= ws.vh + 1, `dock is on screen: ${JSON.stringify(ws.dockBox)}`);
    assert.deepEqual(ws.overlaps, [], `dock must not cover station panel controls: ${JSON.stringify(ws.overlaps)}`);
    assert.ok(ws.sw <= ws.vw, `no horizontal overflow (${ws.sw} > ${ws.vw})`);
    // 2. Direct-child layout (.boring-main > .shell-v2-station-panel), matching ShellV2StationStrip's non-workspace portal host.
    await page.evaluate(() => {
      const main = document.querySelector(".boring-main");
      const panelEl = document.querySelector('[data-testid="shell-v2-station-panel"]');
      const dock = document.querySelector('[data-testid="answer-notice-dock"]');
      if (main && panelEl && dock && panelEl.parentElement !== main) main.insertBefore(panelEl, dock);
    });
    const direct = await checkDockWithPanel("direct");
    assert.equal(direct.directChild, true, "station panel is a direct child of .boring-main");
    assert.notEqual(direct.dockDisplay, "none", "answer notice dock must stay visible when station panel is a direct child of .boring-main");
    assert.ok(direct.dockBox && direct.dockBox.height > 0 && direct.dockBox.bottom <= direct.vh + 1, `dock is on screen: ${JSON.stringify(direct.dockBox)}`);
    assert.deepEqual(direct.overlaps, [], `dock must not cover station panel controls: ${JSON.stringify(direct.overlaps)}`);
    assert.ok(direct.sw <= direct.vw, `no horizontal overflow (${direct.sw} > ${direct.vw})`);
    await notice.getByRole("button", { name: /^Close/ }).click();
    await page.getByTestId("answer-notice-dock").waitFor({ state: "detached", timeout: 3000 });
    assert.equal(state.posts.length, 1);
  });
});

test("m1 + m2 + m3 (browser, phone 390x844): closed-elsewhere notice scrolls into view, omits option number, reads Discard draft in page and dock", { skip, timeout: 120_000 }, async t => {
  const item = yn("pm1", "Pick a color?");
  item.alts = ["Red", "Blue"];
  const state = { items: [item], posts: [] };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: state.items } })],
        ["**/__vibesquad/decisions/answer", route => {
          const req = route.request().postDataJSON();
          state.posts.push(req);
          state.items = []; // closed elsewhere
          return route.fulfill({ json: { ok: false, results: req.answers.map(a => ({ id: a.id, choice: a.choice, status: "rejected", error: "unknown or closed decision id" })) } });
        }],
      ],
      url: baseUrl + DESK,
      contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
    });
    await page.locator("button", { hasText: /^Needs you/ }).first().click();
    const card = page.getByTestId("boring-decision-card-pm1");
    await card.waitFor({ timeout: 8000 });
    await card.getByRole("button", { name: /Blue/ }).click();
    await page.getByTestId("boring-decision-send-btn").first().click();
    await page.getByTestId("boring-decision-send-now-btn").first().click();
    const notice = page.locator('[data-testid="answer-notice-gone:pm1"]').first();
    await notice.waitFor({ timeout: 8000 });
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "answer-notice-gone:pm1", null, { timeout: 3000 });
    const noticeBox = await notice.boundingBox();
    const barBox = await page.getByTestId("boring-decision-bar").boundingBox();
    assert.ok(noticeBox && noticeBox.y >= -1 && noticeBox.y + noticeBox.height <= 845, `notice is in phone viewport: ${JSON.stringify(noticeBox)}`);
    assert.ok(!barBox || noticeBox.y + noticeBox.height <= barBox.y + 1, `notice is not hidden behind sticky bar: notice=${JSON.stringify(noticeBox)} bar=${JSON.stringify(barBox)}`);
    const text = await notice.innerText();
    assert.match(text, /· "Blue"/);
    assert.doesNotMatch(text, /option 2/);
    const pageBtn = notice.getByRole("button", { name: /^Discard draft:/ });
    assert.equal((await pageBtn.innerText()).trim(), "Discard draft");
    // Switch to Chat tab so AnswerNoticeDock renders the notice on phone.
    await page.locator("button", { hasText: /^Chat$/ }).first().click();
    const dock = page.getByTestId("answer-notice-dock");
    await dock.waitFor({ timeout: 5000 });
    const dockBtn = dock.locator('[data-testid="answer-notice-gone:pm1"]').getByRole("button", { name: /^Discard draft:/ });
    assert.equal((await dockBtn.innerText()).trim(), "Discard draft");
    await dockBtn.click();
    await dock.waitFor({ state: "detached", timeout: 3000 });
    // Reopening the ask has no saved draft left.
    state.items = [item];
    await page.locator("button", { hasText: /^Needs you/ }).first().click();
    await card.waitFor({ timeout: 8000 });
    assert.equal(await page.getByTestId("boring-decision-send-btn").count(), 0, "discarded draft did not come back");
  });
});
