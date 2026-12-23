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
      initScript: shell === "v2" ? 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")' : 'localStorage.setItem("vs.vibePicked", "1"); localStorage.removeItem("vs.shell")',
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
async function shots(page, name, { dock = false } = {}) {
  for (const width of [320, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(100);
    await noOverflow(page, `${name} @${width}`);
    const shown = page.locator('[data-testid="answer-notices"] > li');
    await shown.first().waitFor({ timeout: 5000 });
    assert.ok(await shown.first().isVisible(), `${name} @${width}: the notice is on screen`);
    if (dock) { await page.waitForTimeout(150); await dockClear(page, `${name} @${width}`); }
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
  test(`a long ask's jump row keeps its Answer button inside the card @${width}`, { skip, timeout: 120_000 }, async t => {
    await visit(t, [yn("j1", "Ship the desk change tonight?"), ask("j2", LONG_ASK), yn("j3", "Keep the old rail link?")], async page => {
      await page.getByRole("button", { name: /Direction queue/ }).first().click();
      const row = page.getByTestId("boring-decision-compact-j2");
      await row.waitFor({ timeout: 8000 });
      await row.scrollIntoViewIfNeeded();
      const m = await row.evaluate(card => {
        const c = card.getBoundingClientRect(), b = card.querySelector('[data-testid="boring-decision-jump-j2"]').getBoundingClientRect(), a = card.querySelector(".boring-decision-ask");
        return { c: c.toJSON(), b: b.toJSON(), askW: a.getBoundingClientRect().width, clipped: a.scrollWidth > a.clientWidth };
      });
      assert.ok(m.b.left >= m.c.left - 0.5 && m.b.right <= m.c.right + 0.5 && m.b.width > 0, `the jump button ${JSON.stringify(m.b)} stays in the card ${JSON.stringify(m.c)}`);
      assert.ok(m.askW <= m.c.width + 0.5, `the ask (${m.askW}px) fits the card (${m.c.width}px)`);
      // A jump row is one line (the button may wrap under it): no empty band from the card base's column direction.
      assert.ok(m.c.height <= 100, `the jump row is ${m.c.height}px tall`);
      assert.ok(await page.getByTestId("boring-decision-jump-j2").isVisible());
      // UX minor 3: the column's reply box for the same ask is wide enough to read (Dismiss wraps under it).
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
    // Minor 2: Close by keyboard keeps focus on the page (not BODY).
    await notice.getByRole("button", { name: /^Close/ }).focus();
    await page.keyboard.press("Enter");
    await notice.waitFor({ state: "detached", timeout: 3000 });
    await page.waitForTimeout(50);
    assert.notEqual(await activeTestId(page), "BODY", "closing the notice by keyboard keeps focus on the page");
    // Typing in another ask while one closes: focus and scroll stay put.
    await typeAnswer(page, "g3", "Scarab Spring");
    const other = page.locator('[data-testid="boring-decision-input-g1"]:visible').first();
    await other.focus();
    await page.keyboard.type("note");
    // Every scrolled element before the ask closes: after it, each may only be where it was, or pulled back by the browser
    // clamping to its new (shorter) max scroll when the closed card leaves. Anything else is the page moving under the owner.
    await page.evaluate(() => { window.__scrolled = [document.scrollingElement, ...[...document.querySelectorAll("*")].filter(e => e.scrollTop > 0)].map(e => [e, e.scrollTop]); });
    const boxTop = await other.evaluate(e => e.getBoundingClientRect().top);
    state.items = state.items.filter(i => i.id !== "g3");
    await page.locator('[data-testid="answer-notice-gone:g3"]').first().waitFor({ timeout: 20_000 });
    await page.waitForTimeout(100);
    assert.equal(await activeTestId(page), "boring-decision-input-g1", "focus stays in the box the owner is typing in");
    const moved = await page.evaluate(() => window.__scrolled.map(([e, was]) => ({ was, now: e.scrollTop, clamp: Math.max(0, Math.min(was, e.scrollHeight - e.clientHeight)) }))
      .filter(r => Math.abs(r.now - r.was) > 1 && Math.abs(r.now - r.clamp) > 1));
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
