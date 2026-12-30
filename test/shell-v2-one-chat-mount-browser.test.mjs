import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const SHOT_DIR = process.env.VS_TEST_ONE_CHAT_SHOTS || join(tmpdir(), "hub-newlook-chat");

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const OVERLORD = "rn-overlord";
const agents = [{ id: OVERLORD, title: "Overlord", status: "idle", model: "claude-opus-5-6", cwd: "/workspace/VibeSquad", provider: "claude", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" } }];
const teams = [{ id: "vibesquad", name: "VibeSquad", color: "#9b72e8", paths: ["VibeSquad"], lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] }] }];
const events = Array.from({ length: 20 }, (_, n) => [
  { type: "input", owner: true, text: `Question ${n + 1}: what is left before I can try it?` },
  { type: "output", text: `Answer ${n + 1}. The narrow layout is left, and it is being checked now.` },
  { type: "turn_done" },
]).flat().map((event, seq) => ({ ...event, seq, ts: Date.parse("2026-12-23T23:00:00Z") + seq * 20_000 }));

const options = (viewport, { decisions = [] } = {}) => ({
  url: null,
  contextOptions: { viewport, colorScheme: "dark" },
  defaultTimeout: 10_000,
  initScript: `
    for (const [key, value] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(key, value);
    window.EventSource = class {
      constructor() { setTimeout(() => { this.onopen?.(); this.onmessage?.({ data: ${JSON.stringify(JSON.stringify({ kind: "roster", agents }))} }); }, 0); }
      close() {}
    };`,
  routeHandlers: [
    ["**/api/teams", route => route.fulfill({ json: { teams, folders: [] } })],
    [/\/__vibesquad\//, route => {
      const { pathname } = new URL(route.request().url());
      if (pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: toTimeline(events), hasOlder: false } });
      if (pathname.endsWith("/health")) return route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, exposedIps: [] } });
      if (pathname.endsWith("/runner/status")) return route.fulfill({ json: { enabled: true } });
      if (pathname.endsWith("/first-run/status")) return route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } });
      if (pathname.endsWith("/log")) return route.fulfill({ json: [] });
      if (pathname.endsWith("/decisions")) return route.fulfill({ json: { ok: true, items: decisions } });
      if (pathname.endsWith("/proposals/find")) return route.fulfill({ json: { ok: true, items: [] } });
      if (pathname.endsWith("/proposals/stages")) return route.fulfill({ json: { ok: true, stages: {} } });
      if (pathname.includes("/scheduler/")) return route.fulfill({ json: { ok: true, projects: {}, work: [], events: [], pending: {} } });
      if (pathname.endsWith("/leave")) return route.fulfill({ json: { ok: true, projects: [] } });
      if (pathname.includes("/conference/")) return route.fulfill({ json: { ok: true, rooms: [] } });
      if (pathname.endsWith("/timeline-promises")) return route.fulfill({ json: { promises: [] } });
      return route.fulfill({ json: { ok: true } });
    }],
  ],
});

async function open(openPage, baseUrl, viewport = { width: 1440, height: 900 }, { narrow = false, decisions = [], initScript } = {}) {
  const { page } = await openPage(options(viewport, { decisions }));
  if (initScript) await page.addInitScript(initScript);
  const loads = [];
  page.on("request", request => { if (request.url().includes(`${OVERLORD}/timeline`)) loads.push(request.url()); });
  await page.goto(`${baseUrl}/?team=vibesquad`);
  await page.locator("#station-tab-timeline").click();
  const chat = page.locator("#shell-v2-overlord-chat");
  await chat.getByText("Answer 20.").waitFor({ state: narrow ? "attached" : "visible" });
  const go = async where => {
    await page.locator({ decide: '[data-testid="shell-v2-decide-open"]', home: '[data-testid="shell-v2-wordmark"]', project: "[data-rail-project]" }[where] ?? `#station-tab-${where}`).first().click();
    await page.waitForTimeout(250);
  };
  return { page, chat, loads, go };
}
const session = (t, fn) => withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, fn);

test("the chat is one element on every page: same node, place, draft and attachment, and no second load", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page, chat, loads, go } = await open(openPage, baseUrl);
    await chat.getByRole("textbox", { name: "Message Overlord" }).fill("half a thought");
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), chat.getByRole("button", { name: /attach/i }).first().click()]);
    await chooser.setFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("hi") });
    await chat.getByText("note.txt").waitFor();
    await chat.locator(".timeline").hover();
    await page.mouse.wheel(0, -900);
    await page.waitForTimeout(250);
    const read = () => chat.evaluate(el => ({ same: el === (window.firstChat ??= el), draft: el.querySelector("textarea").value, note: el.innerText.includes("note.txt"), top: el.querySelector(".timeline").scrollTop, width: Math.round(el.getBoundingClientRect().width) }));
    const before = await read();
    const loaded = loads.length;
    assert.ok(before.top > 0, "the reader has scrolled up, not to the very top");
    for (const where of ["wireframe", "decide", "timeline", "home", "project", "usage", "decide"]) {
      await go(where);
      const now = await read();
      assert.ok(Math.abs(now.top - before.top) <= 2, `${where}: place moved from ${before.top} to ${now.top}`);
      assert.deepEqual({ ...now, top: 0 }, { ...before, top: 0 }, where);
    }
    assert.equal(loads.length, loaded, "the chat history is not loaded again");
  });
});

test("the chat width dragged on Decide is kept on every page and after a reload", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page, chat, go } = await open(openPage, baseUrl);
    const width = () => chat.evaluate(el => Math.round(el.getBoundingClientRect().width));
    const start = await width();
    await go("decide");
    assert.equal(await width(), start);
    const box = await page.getByRole("separator", { name: "Overlord chat width" }).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + 300);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 - 100, box.y + 300, { steps: 4 });
    await page.mouse.up();
    assert.equal(await width(), start + 100);
    for (const where of ["timeline", "home"]) { await go(where); assert.equal(await width(), start + 100, where); }
    await page.reload();
    await chat.waitFor();
    await page.waitForTimeout(300);
    assert.equal(await width(), start + 100, "after a reload");
    const separator = page.getByRole("separator", { name: "Overlord chat width" });
    await separator.press("Enter");
    assert.equal(await width(), start, "Enter goes back to a quarter");
  });
});

test("asking for a page puts a full-size chat back at the side, also for the page already open", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page, go } = await open(openPage, baseUrl);
    const toggle = page.getByTestId("shell-v2-chat-full-toggle");
    for (const where of ["timeline", "wireframe", "decide", "decide", "home", "project"]) {
      await toggle.click();
      assert.equal(await toggle.innerText(), "Back to side", where);
      await go(where);
      assert.equal(await toggle.innerText(), "Full size", where);
      await page.locator(".mock-ramp:visible, .floor-win:visible").first().waitFor();
      if (where === "project") assert.equal(await page.locator("#station-tab-timeline").getAttribute("aria-pressed"), "true", "a project opens on its Timeline");
    }
  });
});

test("a prompt goes into the box with the cursor after it, and nothing is sent", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page, chat } = await open(openPage, baseUrl);
    const posts = [];
    page.on("request", request => { if (request.method() === "POST" && request.url().includes("/agents/")) posts.push(request.url()); });
    await chat.getByRole("button", { name: "Status", exact: true }).click();
    const box = chat.getByRole("textbox", { name: "Message Overlord" });
    await page.waitForFunction(() => document.activeElement?.matches("#shell-v2-overlord-chat textarea"));
    await page.keyboard.type(" Short, please.");
    assert.equal(await box.inputValue(), "Give me a status update. Short, please.");
    assert.deepEqual(posts, []);
  });
});

for (const width of [1090, 900, 700]) test(`narrow window (${width}px): the page or the chat fills it, and one button switches`, { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page, chat, go } = await open(openPage, baseUrl, { width, height: 800 }, { narrow: true });
    const flip = page.getByTestId("shell-v2-chat-switch");
    const box = page.locator("#shell-v2-overlord-chat textarea");
    const list = chat.locator(".timeline");
    const center = page.locator(".shell-v2-cockpit-center");
    const pageOnly = async where => {
      assert.equal(await flip.innerText(), "Open Overlord chat", where);
      assert.equal(await box.isVisible(), false, where);
      assert.ok((await page.locator(".mock-ramp:visible, .floor-win:visible").first().boundingBox()).width > width - 120, where);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), where);
    };
    await pageOnly("start");
    await flip.click();
    assert.equal(await flip.innerText(), "Back to page");
    assert.equal(await center.isVisible(), false);
    const size = await chat.boundingBox();
    assert.ok(size.height > 650 && size.width > width - 120, JSON.stringify(size));
    if (width === 1090 || width === 700) {
      mkdirSync(SHOT_DIR, { recursive: true });
      await page.screenshot({ path: join(SHOT_DIR, `narrow-${width}.png`) });
    }
    await box.fill("narrow draft");
    await list.evaluate(el => { el.scrollTop = 300; });
    await page.waitForTimeout(100);
    const place = await list.evaluate(el => el.scrollTop);
    assert.ok(place > 200);

    // Tools opens inside the chat, above the message box.
    await chat.getByRole("button", { name: "Tools", exact: true }).click();
    const tools = await page.getByTestId("chat-tools-panel").boundingBox();
    assert.ok(tools.x >= size.x && tools.x + tools.width <= size.x + size.width && tools.y + tools.height <= (await box.boundingBox()).y, JSON.stringify(tools));
    await page.keyboard.press("Escape");
    await page.getByTestId("chat-tools-panel").waitFor({ state: "detached" });

    await flip.click();
    await pageOnly("switched back");
    await flip.click();
    assert.ok(Math.abs(await list.evaluate(el => el.scrollTop) - place) <= 1, "scroll place");
    assert.equal(await box.inputValue(), "narrow draft");

    // Asking for a page shows the page, also the one already open.
    for (const where of ["timeline", "try", "timeline"]) {
      if (await flip.innerText() !== "Back to page") await flip.click();
      await go(where);
      await pageOnly(where);
    }
    await flip.click();
    assert.equal(await box.inputValue(), "narrow draft");
  });
});

test("narrow window: Home fits, keeps the draft, and typing in the chat survives the window getting narrow", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page } = await open(openPage, baseUrl, undefined, { initScript: () => {
      // Hold the resize notification while the browser applies the narrow CSS.
      const matchMedia = window.matchMedia.bind(window);
      window.matchMedia = query => {
        const media = matchMedia(query);
        if (query === "(min-width: 1091px)") media.addEventListener("change", event => {
          if (!event.isTrusted || event.matches) return;
          event.stopImmediatePropagation();
          window.deliverNarrowChange = () => media.dispatchEvent(new MediaQueryListEvent("change", {
            media: event.media, matches: event.matches,
          }));
        });
        return media;
      };
    } });
    const flip = page.getByTestId("shell-v2-chat-switch");
    const box = page.locator("#shell-v2-overlord-chat textarea");
    assert.equal(await flip.isVisible(), false);
    await box.fill("narrow draft");
    await page.setViewportSize({ width: 1000, height: 800 });
    await page.waitForFunction(() => typeof window.deliverNarrowChange === "function");
    await flip.waitFor({ state: "visible" });
    assert.equal(await box.isVisible(), true, "narrow CSS keeps the composer visible before the resize callback");
    assert.equal(await box.evaluate(el => el === document.activeElement), true);
    await page.evaluate(() => { window.deliverNarrowChange(); });
    await flip.filter({ hasText: "Back to page" }).waitFor();
    await box.waitFor({ state: "visible" });
    assert.equal(await box.evaluate(el => el === document.activeElement), true);
    await page.getByTestId("shell-v2-wordmark").click();
    await box.waitFor({ state: "hidden" });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "Home fits");
    await flip.filter({ hasText: /^Open / }).click();
    await box.waitFor({ state: "visible" });
    assert.equal(await box.inputValue(), "narrow draft");
    const rect = await box.boundingBox(), bar = await flip.boundingBox();
    assert.ok(rect.y + rect.height < bar.y && bar.y + bar.height <= 800);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  });
});

test("narrow window: a page that hands text to the chat brings the chat to the front with the cursor in it", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page, go } = await open(openPage, baseUrl, { width: 1000, height: 800 }, { narrow: true });
    await go("try");
    await page.getByRole("button", { name: "Ask Overlord" }).first().click();
    await page.waitForFunction(() => document.activeElement?.matches("#shell-v2-overlord-chat textarea"));
    assert.equal(await page.getByTestId("shell-v2-chat-switch").innerText(), "Back to page");
  });
});

test("narrow window: Ask Overlord on the Timeline, with no text to hand over, brings the chat to the front", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page } = await open(openPage, baseUrl, { width: 1000, height: 800 }, { narrow: true });
    const box = page.locator("#shell-v2-overlord-chat textarea");
    assert.equal(await box.isVisible(), false);
    await page.getByTestId("pv-other-views-btn").click();
    await page.getByTestId("pv-switch-timeline").click();
    await page.getByTestId("fg-ask-overlord").click();
    await page.waitForFunction(() => document.activeElement?.matches("#shell-v2-overlord-chat textarea"), null, { timeout: 5_000 });
    assert.equal(await page.getByTestId("shell-v2-chat-switch").innerText(), "Back to page");
    assert.equal(await box.inputValue(), "");
  });
});

test("idea-3629: resizing 1440 -> 900 -> 1440 keeps the saved chat width, and narrow with an open decision never collapses", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const openDecision = {
      id: "ny-3629",
      source: "log",
      ask: "Ship the narrow layout check?",
      decides: "Whether the narrow layout guard stays active.",
      lean: "Keep it",
      alts: ["Wait"],
      kind: "yesno",
      structured: true,
      squad: "vibesquad",
      squadName: "VibeSquad",
      lane: "vibesquad",
      askerId: OVERLORD,
      ts: Date.now(),
      asker: { id: OVERLORD, title: "Overlord", live: true },
    };
    const { page, chat } = await open(openPage, baseUrl, { width: 1440, height: 900 }, { decisions: [openDecision] });
    // Confirm the open decision actually loaded and is counted by the UI.
    await page.getByTestId("shell-v2-decide-open").filter({ hasText: /1/ }).waitFor({ state: "visible", timeout: 5_000 });
    const width = () => chat.evaluate(el => Math.round(el.getBoundingClientRect().width));
    const start = await width();
    const sep = page.getByRole("separator", { name: "Overlord chat width" });
    const box = await sep.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + 300);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 - 120, box.y + 300, { steps: 4 });
    await page.mouse.up();
    const saved = await width();
    assert.equal(saved, start + 120, "saved dragged width at 1440");

    // Shrink to 900px: chat stays usable and tall (not collapsed), even with an open decision.
    await page.setViewportSize({ width: 900, height: 800 });
    await page.waitForTimeout(150);
    const narrowSize = await chat.boundingBox();
    assert.ok(narrowSize.height > 650 && narrowSize.width > 900 - 120, `narrow 900px chat collapsed: ${JSON.stringify(narrowSize)}`);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no horizontal overflow at 900px");

    // Grow back to 1440px: saved dragged width returns intact.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(150);
    assert.equal(await width(), saved, "1440 -> 900 -> 1440 restores saved chat width");
  });
});

for (const width of [1090, 700]) test(`narrow window (${width}px): with Tools open in the chat, the page still covers the whole chat and takes the clicks`, { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page, chat, go } = await open(openPage, baseUrl, { width, height: 800 }, { narrow: true });
    const flip = page.getByTestId("shell-v2-chat-switch");
    const tools = page.getByTestId("chat-tools-panel");
    const box = page.locator("#shell-v2-overlord-chat textarea");
    await flip.click();
    await chat.getByRole("button", { name: "Tools", exact: true }).click();
    await tools.waitFor();
    assert.equal(await box.isVisible(), true, "the chat stays readable beside Tools");
    for (const where of ["back", "try", "timeline"]) {
      if (await flip.innerText() !== "Back to page") await flip.click();
      await tools.waitFor();
      if (where === "back") await flip.click(); else await go(where);
      assert.equal(await flip.innerText(), "Open Overlord chat", where);
      const showing = await chat.evaluate(el => [el, ...el.querySelectorAll("*")].filter(node => node.checkVisibility({ visibilityProperty: true })).map(node => node.className).slice(0, 5));
      assert.deepEqual(showing, [], `${where}: parts of the chat left over the page`);
      const hit = await chat.evaluate(el => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 3)); });
      assert.equal(hit, false, `${where}: the chat takes the page's clicks`);
    }
  });
});
