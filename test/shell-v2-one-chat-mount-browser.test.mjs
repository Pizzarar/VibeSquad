import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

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

const options = viewport => ({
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
      if (pathname.endsWith("/decisions") || pathname.endsWith("/proposals/find")) return route.fulfill({ json: { ok: true, items: [] } });
      if (pathname.endsWith("/proposals/stages")) return route.fulfill({ json: { ok: true, stages: {} } });
      if (pathname.includes("/scheduler/")) return route.fulfill({ json: { ok: true, projects: {}, work: [], events: [], pending: {} } });
      if (pathname.endsWith("/leave")) return route.fulfill({ json: { ok: true, projects: [] } });
      if (pathname.includes("/conference/")) return route.fulfill({ json: { ok: true, rooms: [] } });
      return route.fulfill({ json: { ok: true } });
    }],
  ],
});

async function open(openPage, baseUrl, viewport = { width: 1440, height: 900 }) {
  const { page } = await openPage(options(viewport));
  const loads = [];
  page.on("request", request => { if (request.url().includes(`${OVERLORD}/timeline`)) loads.push(request.url()); });
  await page.goto(`${baseUrl}/?team=vibesquad`);
  await page.locator("#station-tab-timeline").click();
  const chat = page.locator("#shell-v2-overlord-chat");
  await chat.getByText("Answer 20.").waitFor();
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
      await page.locator(".mock-ramp:visible").first().waitFor();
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

test("one chat on a narrow screen: Home and a project keep the draft and fit", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page } = await openPage(options({ width: 1000, height: 800 }));
    await page.goto(`${baseUrl}/?team=vibesquad`);
    const box = page.locator("#shell-v2-overlord-chat textarea");
    await box.fill("narrow draft");
    await page.getByTestId("shell-v2-wordmark").click();
    await page.waitForTimeout(300);
    assert.equal(await box.inputValue(), "narrow draft");
    assert.equal(await box.isVisible(), true);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  });
});
