// Regression tests for idea-3609 (Esc with Tools open and focus outside the chat drawer)
// and idea-3611 (short-window composer clipping and <=300px mid-turn Tab order).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const overlord = {
  id: "rn-overlord",
  title: "Overlord",
  status: "running",
  provider: "codex",
  model: "gpt-6-sol",
  cwd: "/workspace/project",
  labels: { team: "vibesquad", lane: "hub", role: "lead" },
  lastUsage: { contextWindowUsedTokens: 42_000, inputTokens: 42_000 },
};
const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }] }];
const entries = Array.from({ length: 24 }, (_, i) => ({
  item: { type: "assistant_message", text: `Chat update ${i}` },
  timestamp: new Date(1700000000000 + i * 1000).toISOString(),
  seqStart: i + 1,
}));
const decisions = Array.from({ length: 5 }, (_, i) => ({
  id: `ask-${i}`,
  squad: "vibesquad",
  lane: "hub",
  ask: `Decision ${i}: pick an option`,
  kind: "yesno",
  decides: "Affects the layout.",
  lean: "Yes",
  alts: ["Yes", "No"],
  ts: Date.now() - i * 1000,
}));

async function open(openPage, baseUrl, { viewport = { width: 1440, height: 900 }, skin = "off", columnWidth = 0, items = [], url = "/?team=vibesquad&focus=1&agent=station%3Ausage", waitForTools = true } = {}) {
  const { page } = await openPage({
    contextOptions: { viewport, colorScheme: "dark" },
    initScript: `
      localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "${skin}"); localStorage.setItem("vs.firstRunDone", "1");
      ${columnWidth ? `localStorage.setItem("vs.cockpitChatWidth.v2", "${columnWidth}");` : ""}
      window.EventSource = class { constructor() { window.emitRunner = e => this.onmessage({ data: JSON.stringify(e) });
        setTimeout(() => { this.onopen(); window.emitRunner({ kind: "roster", agents: ${JSON.stringify([overlord])} }); }, 0); } close() {} };
    `,
    routeHandlers: [
      ["**/api/teams", route => route.fulfill({ json: { teams, folders: [] } })],
      [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
      ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
      ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
      ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
      ["**/__vibesquad/decisions", route => route.fulfill({ json: { items } })],
      ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work: [], projects: {} } })],
      ["**/__vibesquad/inbox?*", route => route.fulfill({ json: { ok: true, cards: [] } })],
      ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
      ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
      ["**/__vibesquad/leave?*", route => route.fulfill({ json: { ok: true, projects: [] } })],
      ["**/__vibesquad/conference/**", route => route.fulfill({ json: { ok: true, rooms: [] } })],
      [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries, hasOlder: false } })],
      [/\/__vibesquad\/fs\/list/, route => route.fulfill({ json: { entries: [] } })],
      [/\/__vibesquad\/terminals(?:\?|$)/, route => route.fulfill({ json: { terminals: [] } })],
    ],
    url: baseUrl + url,
  });
  const chat = page.locator("#shell-v2-overlord-chat");
  if (waitForTools) await chat.getByTestId("one-chat-tools-btn").waitFor();
  else await chat.waitFor({ state: "attached" });
  return { page, chat, tools: chat.getByTestId("one-chat-tools-btn"), panel: chat.getByTestId("chat-tools-panel") };
}

const session = (t, fn) => withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe, serve: serveDist }, fn);
const focused = loc => loc.evaluate(el => el === document.activeElement);
const inside = (inner, outer) => inner.x >= outer.x - 1 && inner.x + inner.width <= outer.x + outer.width + 1
  && inner.y >= outer.y - 1 && inner.y + inner.height <= outer.y + outer.height + 1;

async function openUsageFromTimeline(page, skin) {
  if (skin === "final-mock") {
    const more = page.getByTestId("shell-v2-mock-more-trigger");
    if (await page.locator("#station-tab-usage").isVisible()) {
      await page.locator("#station-tab-usage").click();
    } else if (await more.count() && await more.isVisible()) {
      await more.click();
      await page.locator(".shell-v2-mock-more-menu #station-tab-usage").click();
    } else {
      await page.locator(".shell-v2-cockpit-stations > summary").click();
      const innerMore = page.locator(".shell-v2-station-more-summary");
      if (await innerMore.count() && await innerMore.isVisible()) await innerMore.click();
      await page.locator("#station-tab-usage").click();
    }
    await page.locator('#station-tab-usage[aria-pressed="true"]').waitFor({ state: "attached", timeout: 5_000 });
  }
}

test("idea-3609: Escape closes chat Tools before the open station when focus is outside the chat drawer", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    for (const skin of ["off", "final-mock"]) {
      await t.test(`skin=${skin}: focus on station panel or document.body`, async () => {
        const startUrl = skin === "final-mock" ? "/?team=vibesquad&focus=1" : "/?team=vibesquad&focus=1&agent=station%3Ausage";
        const { page, tools, panel } = await open(openPage, baseUrl, { skin, url: startUrl });
        await openUsageFromTimeline(page, skin);
        const stationPanel = page.getByTestId("shell-v2-station-panel");
        await stationPanel.waitFor();

        // Focus moved to a button/area inside the station (outside the chat drawer).
        await tools.click();
        await panel.waitFor();
        const stationUrl = page.url();
        await page.locator("#station-tab-timeline, #station-tab-usage").first().focus();
        assert.equal(await page.evaluate(() => !!document.activeElement?.closest("#shell-v2-overlord-chat")), false, "focus is outside chat drawer");

        await page.keyboard.press("Escape");
        await panel.waitFor({ state: "detached", timeout: 5_000 });
        assert.equal(page.url(), stationUrl, "first Escape leaves the station open");
        assert.equal(await stationPanel.count(), 1, "station panel stays open");
        assert.equal(await page.locator('#station-tab-usage').getAttribute("aria-pressed"), "true", "Usage stays active after first Escape");
        assert.ok(await focused(tools), "first Escape returns focus to Tools");

        // Next Escape behaves as before (closes the Usage station).
        const backTab = skin === "final-mock" ? "#station-tab-timeline" : "#station-tab-try";
        await page.keyboard.press("Escape");
        await page.locator('#station-tab-usage[aria-pressed="false"]').waitFor({ state: "attached", timeout: 5_000 });
        assert.equal(await page.locator(backTab).getAttribute("aria-pressed"), "true", `second Escape returns to ${backTab}`);

        // Repeat with focus on document.body (e.g. clicking blank page space).
        await openUsageFromTimeline(page, skin);
        if (skin !== "final-mock") await page.goto(stationUrl);
        await tools.waitFor();
        await stationPanel.waitFor();
        await tools.click();
        await panel.waitFor();
        const bodyStationUrl = page.url();
        await page.evaluate(() => { (document.activeElement instanceof HTMLElement) && document.activeElement.blur(); });
        assert.equal(await page.evaluate(() => document.activeElement === document.body), true, "focus is on document.body");

        await page.keyboard.press("Escape");
        await panel.waitFor({ state: "detached", timeout: 5_000 });
        assert.equal(page.url(), bodyStationUrl, "Escape from body closes Tools, not the station");
        assert.equal(await stationPanel.count(), 1, "station panel stays open after Escape from body");
        assert.equal(await page.locator('#station-tab-usage').getAttribute("aria-pressed"), "true", "Usage stays active after Escape from body");
        assert.ok(await focused(tools), "focus returns to Tools from body");

        await page.keyboard.press("Escape");
        await page.locator('#station-tab-usage[aria-pressed="false"]').waitFor({ state: "attached", timeout: 5_000 });
        assert.equal(await page.locator(backTab).getAttribute("aria-pressed"), "true", `second Escape from body returns to ${backTab}`);
      });
    }
  });
});

test("idea-3609: Escape does NOT swallow a hidden Tools panel behind the page on narrow screens", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page, tools, panel } = await open(openPage, baseUrl, { skin: "final-mock", viewport: { width: 700, height: 800 }, url: "/?team=vibesquad&focus=1", waitForTools: false });
    await openUsageFromTimeline(page, "final-mock");
    const flip = page.getByTestId("shell-v2-chat-switch");
    await flip.waitFor();
    await flip.click();
    await tools.click();
    await panel.waitFor();
    await flip.click();
    assert.equal(await flip.innerText(), "Open Overlord chat");
    // Tools is mounted but hidden behind the page; Escape must act on the page, not close hidden Tools.
    await page.keyboard.press("Escape");
    await page.locator('#station-tab-usage[aria-pressed="false"]').waitFor({ state: "attached", timeout: 5_000 });
    assert.equal(await page.locator("#station-tab-timeline").getAttribute("aria-pressed"), "true", "Escape returns to Timeline behind hidden Tools");
    await flip.click();
    assert.equal(await panel.count(), 1, "hidden Tools stayed open while Escape acted on the page");
  });
});

test("idea-3609: Escape yields to an open dialog even when focus is outside the chat drawer", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page, tools, panel } = await open(openPage, baseUrl, { skin: "final-mock" });
    await tools.click();
    await panel.waitFor();
    // Open the command palette (role="dialog") outside the chat drawer.
    await page.keyboard.press("Control+k");
    const palette = page.locator('[role="dialog"], dialog[open]').first();
    await palette.waitFor();
    await page.keyboard.press("Escape");
    await palette.waitFor({ state: "detached" });
    assert.equal(await panel.count(), 1, "Escape closed the dialog, not Tools");
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });
    assert.ok(await focused(tools), "next Escape closes Tools");
  });
});

test("idea-3638: Escape closes an open context menu before chat Tools", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    for (const skin of ["off", "final-mock"]) {
      await t.test(`skin=${skin}`, async () => {
        const menu = (page) => page.getByTestId("custom-context-menu");
        if (skin === "off") {
          // With skin="off", Tools overlays .drawer-shell and hides .tl-assistant; open the real context menu from Home's visible project actions button.
          const { page, tools, panel } = await open(openPage, baseUrl, { skin, url: "/?team=vibesquad&view=home" });
          const actions = page.getByRole("button", { name: "Project actions" });
          await actions.waitFor();

          await tools.click();
          await panel.waitFor();
          await actions.click();
          await menu(page).waitFor();
          assert.equal(await menu(page).getAttribute("role"), "menu");
          await menu(page).locator('[role="menuitem"]').first().focus();
          assert.equal(await page.evaluate(() => !!document.activeElement?.closest("#shell-v2-overlord-chat")), false, "focus is on the menu outside the chat drawer");
          await page.keyboard.press("Escape");
          await menu(page).waitFor({ state: "detached", timeout: 5_000 });
          assert.equal(await panel.count(), 1, "first Escape closes only the context menu, not Tools");
          await page.keyboard.press("Escape");
          await panel.waitFor({ state: "detached", timeout: 5_000 });
          assert.ok(await focused(tools), "second Escape closes Tools");
          await page.close();
          return;
        }

        const { page, chat, tools, panel } = await open(openPage, baseUrl, { skin });
        const msg = chat.locator(".tl-assistant").last();
        await msg.waitFor();

        // Focus inside the chat drawer (right-clicked message)
        await tools.click();
        await panel.waitFor();
        await msg.scrollIntoViewIfNeeded();
        await msg.click({ button: "right" });
        await menu(page).waitFor();
        assert.equal(await menu(page).getAttribute("role"), "menu");
        await page.keyboard.press("Escape");
        await menu(page).waitFor({ state: "detached", timeout: 5_000 });
        assert.equal(await panel.count(), 1, "first Escape closes only the context menu, not Tools");
        await page.keyboard.press("Escape");
        await panel.waitFor({ state: "detached", timeout: 5_000 });
        assert.ok(await focused(tools), "second Escape closes Tools");

        // Focus moved onto a menuitem (outside #shell-v2-overlord-chat)
        await tools.click();
        await panel.waitFor();
        await msg.scrollIntoViewIfNeeded();
        await msg.click({ button: "right" });
        await menu(page).waitFor();
        await menu(page).locator('[role="menuitem"]').first().focus();
        assert.equal(await page.evaluate(() => !!document.activeElement?.closest("#shell-v2-overlord-chat")), false, "focus is on the menu outside the chat drawer");
        await page.keyboard.press("Escape");
        await menu(page).waitFor({ state: "detached", timeout: 5_000 });
        assert.equal(await panel.count(), 1, "first Escape from menuitem closes only the context menu, not Tools");
        await page.keyboard.press("Escape");
        await panel.waitFor({ state: "detached", timeout: 5_000 });
        assert.ok(await focused(tools), "second Escape from menuitem closes Tools");
        await page.close();
      });
    }
  });
});

test("idea-3647: Escape closes a visible [role='menu'] before closing an open station when chat Tools is closed", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    for (const skin of ["off", "final-mock"]) {
      await t.test(`skin=${skin}`, async () => {
        const startUrl = skin === "final-mock" ? "/?team=vibesquad&focus=1" : "/?team=vibesquad&focus=1&agent=station%3Ausage";
        const { page, chat, panel } = await open(openPage, baseUrl, { skin, url: startUrl });
        await openUsageFromTimeline(page, skin);
        const stationPanel = page.getByTestId("shell-v2-station-panel");
        await stationPanel.waitFor();
        assert.equal(await panel.count(), 0, "chat Tools is closed");

        const msg = chat.locator(".tl-assistant").last();
        await msg.waitFor();
        await msg.scrollIntoViewIfNeeded();
        await msg.click({ button: "right" });
        const menu = page.getByTestId("custom-context-menu");
        await menu.waitFor();
        const stationUrl = page.url();

        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "detached", timeout: 5_000 });
        assert.equal(page.url(), stationUrl, "first Escape closes only the menu, not the station");
        assert.equal(await page.locator("#station-tab-usage").getAttribute("aria-pressed"), "true", "Usage stays open after first Escape");

        const backTab = skin === "final-mock" ? "#station-tab-timeline" : "#station-tab-try";
        await page.keyboard.press("Escape");
        await page.locator('#station-tab-usage[aria-pressed="false"]').waitFor({ state: "attached", timeout: 5_000 });
        assert.equal(await page.locator(backTab).getAttribute("aria-pressed"), "true", `second Escape returns to ${backTab}`);
        await page.close();
      });
    }
  });
});

test("idea-3254: AgentDrawer guards a second send while the first send is in-flight", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const idleOverlord = { ...overlord, status: "idle" };
    const sent = [];
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: `
        localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.firstRunDone", "1");
        window.EventSource = class { constructor() { window.emitRunner = e => this.onmessage({ data: JSON.stringify(e) });
          setTimeout(() => { this.onopen(); window.emitRunner({ kind: "roster", agents: ${JSON.stringify([idleOverlord])} }); }, 0); } close() {} };
      `,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [] } })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work: [], projects: {} } })],
        ["**/__vibesquad/inbox?*", route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
        ["**/__vibesquad/leave?*", route => route.fulfill({ json: { ok: true, projects: [] } })],
        ["**/__vibesquad/conference/**", route => route.fulfill({ json: { ok: true, rooms: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries, hasOlder: false } })],
        [/\/runner\/agents\/[^/]+\/input$/, async route => {
          const body = JSON.parse(route.request().postData() || "{}");
          sent.push(body.text);
          if (sent.length === 1) await firstGate;
          await route.fulfill({ json: { ok: true } });
        }],
        [/\/__vibesquad\/fs\/list/, route => route.fulfill({ json: { entries: [] } })],
        [/\/__vibesquad\/terminals(?:\?|$)/, route => route.fulfill({ json: { terminals: [] } })],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1",
    });
    const chat = page.locator("#shell-v2-overlord-chat");
    const box = chat.getByRole("textbox", { name: "Message Overlord" });
    await box.waitFor();
    await box.fill("first message");

    // Fire two Enter presses in the same tick (before React re-renders busy=true) to exercise sendLock.current.held.
    await box.evaluate((el) => {
      const fire = () => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      fire();
      fire();
    });
    await page.waitForTimeout(150);
    assert.deepEqual(sent, ["first message"], "same-tick double Enter sends only once while first send is in-flight");

    // Also verify a subsequent send button click while still in-flight does not dispatch a second request.
    await chat.locator(".shell-v2-chat-send").click({ force: true }).catch(() => {});
    await page.waitForTimeout(100);
    assert.deepEqual(sent, ["first message"], "send remains guarded while first send is still in-flight");

    releaseFirst();
    await page.waitForTimeout(150);
    await box.fill("second message");
    await box.press("Enter");
    await page.waitForFunction(() => true);
    await page.waitForTimeout(200);
    assert.deepEqual(sent, ["first message", "second message"], "lock releases once first send settles");
    await page.close();
  });
});

test("idea-3611: composer row does not clip in short windows and keeps visual Tab order at <=300px mid-turn", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    for (const skin of ["off", "final-mock"]) {
      for (const viewport of [{ width: 1440, height: 700 }, { width: 1280, height: 600 }]) {
        await t.test(`skin=${skin} ${viewport.width}x${viewport.height}: no composer clipping`, async () => {
          const { page, chat } = await open(openPage, baseUrl, { skin, viewport, items: decisions });
          // One Decide removed Needs you / data-more-open / data-decision-open from the right rail.
          assert.equal(await page.locator('.shell-v2-right-panels[data-more-open], .shell-v2-right-panels[data-decision-open]').count(), 0);
          assert.equal(await page.getByTestId("shell-v2-right-stack").getByRole("region", { name: "Needs you" }).count(), 0);

          const row = chat.locator(".composer-row");
          await row.waitFor();
          const rowBox = await row.boundingBox();
          const chatBox = await chat.boundingBox();
          assert.ok(rowBox && chatBox, "composer row and chat panel are laid out");
          assert.ok(inside(rowBox, chatBox), `composer row ${JSON.stringify(rowBox)} fits inside chat panel ${JSON.stringify(chatBox)}`);
          assert.ok(rowBox.y + rowBox.height <= viewport.height + 1, `composer row bottom ${rowBox.y + rowBox.height} <= viewport ${viewport.height}`);
          for (const sel of ["textarea", '[data-testid="composer-stop-btn"]', '[data-testid="one-chat-tools-btn"]', ".shell-v2-chat-send"]) {
            const loc = chat.locator(sel).first();
            if (await loc.count() && await loc.isVisible()) {
              const b = await loc.boundingBox();
              assert.ok(b && b.y + b.height <= viewport.height + 1, `${sel} bottom ${b?.y + b?.height} <= viewport ${viewport.height}`);
            }
          }
          await page.close();
        });
      }

      await t.test(`skin=${skin} <=300px mid-turn: Tab order follows visual order`, async () => {
        const { page, chat } = await open(openPage, baseUrl, { skin, viewport: { width: 1440, height: 900 }, columnWidth: 260, items: decisions });
        const box = chat.getByRole("textbox", { name: "Message Overlord" });
        await box.fill("hello"); // enables Interrupt & send and Send so every control in the row is focusable
        const row = chat.locator(".composer-row");
        const rowWidth = await row.evaluate(el => el.getBoundingClientRect().width);
        assert.ok(rowWidth <= 300, `composer row width ${rowWidth}px <= 300px`);

        const visited = [];
        await box.focus();
        for (let i = 0; i < 8; i++) {
          const info = await row.evaluate(el => {
            const a = document.activeElement;
            if (!a || !el.contains(a)) return null;
            const r = a.getBoundingClientRect();
            return { tag: a.tagName, cls: a.className, x: r.x, y: r.y, bottom: r.bottom, midY: r.y + r.height / 2 };
          });
          if (!info) break;
          visited.push(info);
          await page.keyboard.press("Tab");
        }
        assert.ok(visited.length >= 4, `visited ${visited.length} composer-row controls: ${JSON.stringify(visited)}`);
        for (let i = 1; i < visited.length; i++) {
          const prev = visited[i - 1], cur = visited[i];
          const sameLine = Math.abs(cur.midY - prev.midY) < 12;
          if (sameLine) {
            assert.ok(cur.x >= prev.x - 1, `Tab jumped left on same line: ${JSON.stringify({ prev, cur })}`);
          } else {
            assert.ok(cur.midY >= prev.midY - 1, `Tab jumped up to earlier line: ${JSON.stringify({ prev, cur })}`);
          }
        }
        await page.close();
      });
    }
  });
});
