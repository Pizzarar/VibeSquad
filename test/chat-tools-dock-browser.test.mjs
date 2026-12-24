// New look: Tools opens under the conversation, not over it. Made-up agents, files and log.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { parseToolsShare, toolsCap } from "../src/chatToolsCap.ts";

const shots = process.env.VS_TEST_CHAT_TOOLS_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "hub-tools-panel", "shots");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("the cap follows the chat, and always leaves the conversation room", () => {
  assert.equal(toolsCap(0.4, 800, 600), 320);
  assert.equal(toolsCap(1, 800, 600), 460, "taller still leaves 140px of conversation");
  assert.equal(toolsCap(0, 800, 600), 110);
  assert.equal(toolsCap(1, 300, 160), 80, "a very short chat splits evenly");
  assert.equal(toolsCap(0.1, 300, 160), 80);
  assert.equal(parseToolsShare("0.62"), 0.62);
  for (const bad of [null, "", "0", "-1", "1.2", "NaN", "tall"]) assert.equal(parseToolsShare(bad), null, String(bad));
});

const base = { status: "running", provider: "codex", model: "gpt-6-sol", cwd: "/workspace/project" };
const overlord = { ...base, id: "rn-overlord", title: "Overlord", labels: { team: "vibesquad", lane: "hub", role: "lead" }, lastUsage: { contextWindowUsedTokens: 48_000, inputTokens: 48_000 } };
const workers = (running, idle = 0) => Array.from({ length: running + idle }, (_, i) => ({ ...base, id: `rn-w${i}`, title: `Worker ${i + 1} · made-up job`, status: i < running ? "running" : "idle", labels: { team: "vibesquad", lane: "hub", role: "implement" } }));
const teams = [
  { id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "bug", name: "Bug" }] },
  { id: "other", name: "Other", lanes: [{ id: "main", name: "Main", hub: true }] },
];
const entries = Array.from({ length: 40 }, (_, i) => ({ item: { type: i % 3 ? "assistant_message" : "user_message", text: `Message ${i}: a made-up line of chat that is long enough to wrap in a side column.` },
  timestamp: new Date(1700000000000 + i * 60_000).toISOString(), seqStart: i + 1 }));
const files = n => Array.from({ length: n }, (_, i) => ({ name: `file-${String(i).padStart(2, "0")}.ts`, path: `file-${String(i).padStart(2, "0")}.ts`, kind: "file", size: 900, modifiedAt: "2026-12-01T00:00:00Z" }));
const code = Array.from({ length: 80 }, (_, i) => `export const line${i} = ${i};`).join("\n");

async function open(openPage, baseUrl, { viewport, skin = "final-mock", agents = [overlord, ...workers(2, 13)] }) {
  const { page } = await openPage({
    contextOptions: { viewport, colorScheme: "dark" },
    initScript: `
      localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "${skin}"); localStorage.setItem("vs.firstRunDone", "1");
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "dark" }));
      window.EventSource = class { constructor() { setTimeout(() => { this.onopen?.(); this.onmessage?.({ data: JSON.stringify({ kind: "connected" }) }); this.onmessage?.({ data: ${JSON.stringify(JSON.stringify({ kind: "roster", agents }))} }); }, 0); } close() {} };`,
    routeHandlers: [
      ["**/api/teams", route => route.fulfill({ json: { teams, folders: [] } })],
      [/\/__vibesquad\//, route => {
        const { pathname } = new URL(route.request().url());
        if (pathname.endsWith("/fs/list")) return route.fulfill({ json: { entries: files(40) } });
        if (pathname.endsWith("/fs/read")) return route.fulfill({ contentType: "text/plain", body: code });
        if (pathname.endsWith("/fs/watch")) return; // a long poll that never answers
        if (pathname.endsWith("/terminals")) return route.fulfill({ json: { terminals: [{ id: "t1", cwd: overlord.cwd, name: "shell", pty: true, exited: null }] } });
        if (pathname.endsWith("/terminals/t1/stream")) return route.fulfill({ contentType: "text/event-stream", body: 'data: {"d":"$ ","n":2}\n\n' });
        if (pathname.endsWith("/timeline")) return route.fulfill({ json: { entries, hasOlder: false } });
        if (pathname.endsWith("/health")) return route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"], exposedIps: [] } });
        if (pathname.endsWith("/runner/status")) return route.fulfill({ json: { enabled: true } });
        if (pathname.endsWith("/first-run/status")) return route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } });
        if (pathname.endsWith("/log")) return route.fulfill({ json: [] });
        if (pathname.endsWith("/decisions") || pathname.endsWith("/proposals/find")) return route.fulfill({ json: { ok: true, items: [] } });
        if (pathname.endsWith("/proposals/stages")) return route.fulfill({ json: { ok: true, stages: {} } });
        if (pathname.includes("/scheduler/")) return route.fulfill({ json: { ok: true, projects: {}, work: [], events: [], pending: {} } });
        if (pathname.endsWith("/leave")) return route.fulfill({ json: { ok: true, projects: [] } });
        if (pathname.includes("/conference/")) return route.fulfill({ json: { ok: true, rooms: [] } });
        return route.fulfill({ json: { ok: true, text: "$ " } });
      }],
    ],
  });
  await page.goto(`${baseUrl}/?team=vibesquad`);
  const chat = page.locator("#shell-v2-overlord-chat");
  const tools = chat.getByTestId("one-chat-tools-btn");
  await tools.waitFor();
  return { page, chat, tools, panel: chat.getByTestId("chat-tools-panel"), box: chat.getByRole("textbox", { name: "Message Overlord" }), list: chat.locator(".timeline") };
}

const session = (t, fn) => withBrowserSession({ signal: t.signal, workTimeoutMs: 150_000, chromium: pw.chromium, exe, serve: serveDist }, fn);
const settle = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))));
const clear = async (list, panel) => { const l = await list.boundingBox(), p = await panel.boundingBox(); return l.y + l.height <= p.y + 1; };
const height = async locator => (await locator.boundingBox()).height;

for (const viewport of [{ width: 1440, height: 900 }, { width: 1920, height: 1080 }]) for (const full of [false, true]) {
  const name = `${viewport.width}-${full ? "full" : "side"}`;
  test(`Tools leaves the conversation on screen: ${name}`, { skip }, async t => {
    mkdirSync(shots, { recursive: true });
    await session(t, async ({ openPage, baseUrl }) => {
      const { page, chat, tools, panel, box, list } = await open(openPage, baseUrl, { viewport });
      if (full) await page.getByTestId("shell-v2-chat-full-toggle").click();
      await box.fill("half a thought");
      await chat.getByText("Message 39:").waitFor();
      await tools.click();
      await panel.getByText("13 idle workers").waitFor();
      await settle(page);
      await page.screenshot({ path: join(shots, `workers-${name}.png`) });
      const p = await panel.boundingBox(), l = await list.boundingBox(), c = await chat.boundingBox(), b = await tools.boundingBox();
      assert.ok(p.height < 230, `four rows take ${p.height}px`);
      assert.ok(l.y + l.height <= p.y + 1 && p.y + p.height <= b.y, "conversation, panel, Tools button, top to bottom");
      assert.ok(l.height > c.height * 0.4, `the conversation keeps ${l.height} of ${c.height}px`);
      assert.ok(await list.evaluate(el => el.checkVisibility({ visibilityProperty: true }) && el.scrollHeight - el.scrollTop - el.clientHeight < 2), "the newest message stays in view");
      assert.equal(await panel.getByTestId("chat-tools-resize").count(), 0, "nothing to resize for a short list");
      const tops = await panel.locator("[role=tab], .boring-ctx-collapse").evaluateAll(els => els.map(el => { const r = el.getBoundingClientRect(); return { mid: r.top + r.height / 2, left: r.left, right: r.right }; }));
      assert.ok(tops.every(r => Math.abs(r.mid - tops[0].mid) < 3), `tabs on one line: ${JSON.stringify(tops)}`);
      tops.slice(1).forEach((r, i) => assert.ok(r.left >= tops[i].right - 1, `tab ${i + 2} overlaps`));

      await panel.getByRole("tab", { name: "Files" }).click();
      await panel.getByText("file-39.ts").waitFor({ state: "attached" });
      await settle(page);
      await page.screenshot({ path: join(shots, `files-${name}.png`) });
      const atEnd = () => list.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight < 2);
      assert.ok(await atEnd(), "a taller tab keeps the newest message in view");
      const usual = await height(panel);
      assert.ok(usual > 200 && usual <= c.height * 0.4 + 1, `capped: ${usual} of ${c.height}px`);
      assert.ok(await panel.getByTestId("boring-context-body").evaluate(el => el.scrollHeight > el.clientHeight), "the list scrolls inside");
      await panel.getByTestId("chat-tools-expand").click();
      await settle(page);
      await page.screenshot({ path: join(shots, `files-taller-${name}.png`) });
      assert.ok(await height(panel) > usual + 50);
      assert.ok(await atEnd() && await clear(list, panel), "so does Taller");
      assert.ok(await height(list) >= 90, `${await height(list)}px of conversation at the tallest`);
      assert.equal(await box.inputValue(), "half a thought");
    });
  });
}

test("Tools: reading place, draft, resize, memory and Esc", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page, chat, tools, panel, box, list } = await open(openPage, baseUrl, { viewport: { width: 1920, height: 1080 } });
    const focused = locator => locator.evaluate(el => el === document.activeElement);
    await box.fill("half a thought");
    await chat.getByText("Message 39:").waitFor();
    await list.hover();
    await page.mouse.wheel(0, -900);
    await page.waitForTimeout(300);
    const place = await list.evaluate(el => el.scrollTop);
    const kept = async when => assert.ok(Math.abs(await list.evaluate(el => el.scrollTop) - place) <= 1, `the reading place moved ${when}`);
    await tools.click();
    await panel.getByRole("tab", { name: "Files" }).click();
    await panel.getByText("file-39.ts").waitFor({ state: "attached" });
    await settle(page);
    await kept("on open");
    // The conversation and the composer both work while Tools is open.
    await list.hover();
    await page.mouse.wheel(0, -100);
    await page.waitForTimeout(200);
    assert.ok(await list.evaluate(el => el.scrollTop) < place, "the conversation scrolls");
    await list.evaluate((el, top) => { el.scrollTop = top; }, place);
    await box.press("End");
    await box.pressSequentially(" more");

    const handle = panel.getByTestId("chat-tools-resize");
    const usual = await height(panel);
    const grip = await handle.boundingBox();
    const x = grip.x + grip.width / 2, y = grip.y + grip.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y - 90, { steps: 4 });
    await page.mouse.up();
    await settle(page);
    const dragged = await height(panel);
    assert.ok(Math.abs(dragged - usual - 90) <= 3, `dragged from ${usual} to ${dragged}`);
    await kept("on resize");
    await page.keyboard.press("ArrowDown");
    await settle(page);
    assert.ok(Math.abs(await height(panel) - dragged + 24) <= 3, "the arrow keys resize too");

    // A remembered height is a cap: a short list still takes only what it needs, and a file or shell uses all of it.
    await panel.getByRole("tab", { name: "Workers" }).click();
    await settle(page);
    assert.ok(await height(panel) < 230);
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });
    assert.ok(await focused(tools), "Esc returns to Tools");
    await kept("on close");
    await tools.click();
    await panel.getByRole("tab", { name: "Files" }).click();
    await panel.getByText("file-39.ts").waitFor({ state: "attached" });
    await settle(page);
    assert.ok(Math.abs(await height(panel) - dragged + 24) <= 3, "the height is remembered");
    await panel.getByText("file-00.ts").click();
    await panel.locator(".files-viewer").waitFor();
    await settle(page);
    assert.ok(Math.abs(await height(panel) - dragged + 24) <= 3, "an open file keeps the height");
    await panel.getByRole("tab", { name: "Terminal" }).click();
    await panel.locator(".xterm-screen").waitFor();
    await settle(page);
    assert.ok(await height(panel.locator(".xterm-screen")) > 150, "the shell has room");
    await handle.press("Enter");
    await settle(page);
    assert.ok(Math.abs(await height(panel) - usual) <= 1, "Enter resets");
    assert.equal(await page.evaluate(() => localStorage.getItem("vs.chat-tools.share")), null);

    // Esc works after a click on a message too, and does not close the page behind.
    const url = page.url();
    const at = await list.boundingBox();
    await page.mouse.click(at.x + 4, at.y + at.height / 2);
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });
    assert.ok(await focused(tools));
    assert.equal(page.url(), url);
    await tools.click();
    await panel.getByRole("button", { name: "Close tools" }).click();
    assert.ok(await focused(tools));
    assert.equal(await box.inputValue(), "half a thought more");
  });
});

test("Tools: a broken saved height is ignored, empty tabs use plain words", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page, tools, panel } = await open(openPage, baseUrl, { viewport: { width: 1440, height: 900 }, agents: [{ ...overlord, status: "idle" }] });
    await page.evaluate(() => localStorage.setItem("vs.chat-tools.share", "tall"));
    await tools.click();
    assert.match(await panel.getByTestId("boring-ctx-workers-empty").innerText(), /No workers running here right now/);
    await panel.getByRole("tab", { name: "Feed" }).click();
    assert.match(await panel.getByTestId("boring-ctx-feed-empty").innerText(), /No updates yet/);
    assert.doesNotMatch(await panel.innerText(), /\blane\b/i);
    await panel.getByRole("tab", { name: "Files" }).click();
    await panel.getByText("file-39.ts").waitFor({ state: "attached" });
    await settle(page);
    assert.ok(await height(panel) > 200);
  });
});

test("idea-3613: header working count and Tools > Workers list the same project set (including on Home)", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const roster = [
      overlord, // running, hub, vibesquad (this chat)
      { ...base, id: "rn-bug-lead", title: "Bug Lead", status: "running", labels: { team: "vibesquad", lane: "bug", role: "lead" } },
      { ...base, id: "rn-bug-w1", title: "Bug Worker", status: "running", labels: { team: "vibesquad", lane: "bug", role: "implement" } },
      { ...base, id: "rn-hub-idle", title: "Idle Worker", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "implement" } },
      { ...base, id: "rn-bug-closed", title: "Closed Worker", status: "closed", labels: { team: "vibesquad", lane: "bug", role: "implement" } },
      { ...base, id: "rn-other-run", title: "Other Project Worker", status: "running", labels: { team: "other", lane: "main", role: "implement" } },
    ];
    const { page, tools, panel } = await open(openPage, baseUrl, { viewport: { width: 1440, height: 900 }, agents: roster });
    const headerLabel = page.locator(".shell-v2-right-chat-lanes");
    await tools.click();
    await settle(page);

    const checkParity = async (where) => {
      assert.equal((await headerLabel.innerText()).trim(), "3 agents working", where);
      const liveRows = panel.locator('.boring-ctx-worker:not(.idle)');
      assert.equal(await liveRows.count(), 3, `${where}: 3 live running rows in Tools > Workers`);
      assert.equal(await panel.getByTestId("boring-ctx-worker-rn-overlord").count(), 1, `${where}: overlord listed`);
      assert.equal(await panel.getByTestId("boring-ctx-this-chat").innerText(), "this chat", `${where}: overlord tagged this chat`);
      assert.equal(await panel.getByTestId("boring-ctx-worker-rn-bug-lead").count(), 1, `${where}: bug lead listed`);
      assert.equal(await panel.getByTestId("boring-ctx-worker-rn-bug-w1").count(), 1, `${where}: bug worker listed`);
      assert.equal(await panel.getByTestId("boring-ctx-worker-rn-other-run").count(), 0, `${where}: other project excluded`);
      assert.equal(await panel.getByTestId("boring-ctx-worker-rn-bug-closed").count(), 0, `${where}: closed excluded`);
      assert.match(await panel.getByTestId("boring-ctx-idle-toggle").innerText(), /1 idle worker/, `${where}: idle worker folded`);
      assert.equal(await panel.getByTestId("boring-ctx-worker-rn-hub-idle").count(), 0, `${where}: idle worker hidden behind fold`);
    };

    await checkParity("project");
    // Switch to Home: header must still count the chat's project (3), not sum other projects (4).
    await page.getByTestId("shell-v2-wordmark").first().click();
    await page.waitForTimeout(200);
    await checkParity("home");
    // Expand idle toggle to confirm idle worker is accessible.
    await panel.getByTestId("boring-ctx-idle-toggle").click();
    assert.equal(await panel.getByTestId("boring-ctx-worker-rn-hub-idle").count(), 1, "idle worker visible after expand");
  });
});

test("Tools in a short window and in the narrowest side chat keeps the composer and the conversation usable", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    for (const viewport of [{ width: 1440, height: 520 }, { width: 1440, height: 420 }, { width: 1100, height: 800 }]) {
      const { page, tools, panel, box, list } = await open(openPage, baseUrl, { viewport });
      const at = `${viewport.width}x${viewport.height}`;
      await tools.click();
      await panel.getByRole("tab", { name: "Files" }).click();
      await panel.getByText("file-39.ts").waitFor({ state: "attached" });
      await settle(page);
      await page.screenshot({ path: join(shots, `files-${at}.png`) });
      const p = await panel.boundingBox(), b = await box.boundingBox();
      t.diagnostic(`${at}: panel ${p.height}, conversation ${await height(list)}`);
      assert.ok(p.height >= 60 && p.height <= viewport.height * 0.46, `${at}: panel is ${p.height}px`);
      assert.ok(await clear(list, panel), `${at}: the panel covers no messages`);
      assert.ok(await height(list) >= 60, `${at}: conversation is ${await height(list)}px`);
      assert.ok(p.y + p.height <= b.y, `${at}: the panel stays above the message box`);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), at);
      await page.close();
    }
  });
});

test("old look: Tools still covers the conversation, with its old words", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page, tools, panel, list } = await open(openPage, baseUrl, { viewport: { width: 1920, height: 1080 }, skin: "off", agents: [overlord] });
    await tools.click();
    await settle(page);
    assert.equal(await panel.getAttribute("data-docked"), null);
    assert.equal(await panel.evaluate(el => getComputedStyle(el).position), "absolute");
    assert.equal(await list.evaluate(el => getComputedStyle(el).visibility), "hidden");
    assert.equal(await panel.getByTestId("boring-ctx-workers-empty").innerText(), "No live workers in this lane.");
    assert.equal(await panel.locator("[data-testid=chat-tools-resize], [data-testid=chat-tools-expand]").count(), 0);
  });
});
