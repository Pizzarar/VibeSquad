// Phone chat message actions (owner 5:09 PM ET):
// - No floating action bar over message text on phone; ordinary tap and scroll show nothing.
// - Each message gets one small ⋯ button (>=44px touch target) in its header row beside the sender name.
// - Tapping ⋯ opens a bottom sheet with Copy, Apply to Promise, Park in Inbox (same handlers as desktop).
// - Press-and-hold text selection stays possible (no user-select:none on bodies, no preventDefault on text contextmenu).
// - Android/browser Back closes the sheet via phoneBack layers.
// - Desktop 1280x800 hover bar stays unchanged.
import "./setup/hermetic.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, ensureDist, findBrowser, resolvePlaywright, browserSkipReason, withStepTimeout, closeBrowser, closeServer } from "../scripts/ui-overlap/env.mjs";

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const SHOTS_DIR = process.env.VS_TEST_MSG_MENU_SHOTS || "";
const ANDROID_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36";

const AGENT = {
  id: "rn-phone-msg-menu",
  title: "Overlord",
  status: "idle",
  cwd: "/workspace/vibesquad",
  provider: "claude",
  labels: { team: "vibesquad", lane: "vibesquad", role: "lead" },
};

const TARGET_TEXT = "Here is the exact plan for cleaning up chat actions on mobile so nothing covers the first line.";
const LONG_FILLER = Array.from({ length: 10 }, (_, i) => [
  {
    timestamp: `2026-12-25T16:0${i}:00.000Z`,
    seqStart: i * 2,
    seqEnd: i * 2,
    item: { type: "user_message", text: `Earlier question #${i + 1} about layout spacing.` },
  },
  {
    timestamp: `2026-12-25T16:0${i}:30.000Z`,
    seqStart: i * 2 + 1,
    seqEnd: i * 2 + 1,
    item: { type: "assistant_message", text: `Earlier answer #${i + 1}: everything stays readable and scrollable without overlapping bars.` },
  },
]).flat();

const TIMELINE_ENTRIES = [
  ...LONG_FILLER,
  {
    timestamp: "2026-12-25T17:09:00.000Z",
    seqStart: 100,
    seqEnd: 100,
    item: { type: "user_message", text: "Promise cards on chat get in the way on my phone." },
  },
  {
    timestamp: "2026-12-25T17:09:12.000Z",
    seqStart: 101,
    seqEnd: 101,
    item: { type: "assistant_message", text: TARGET_TEXT },
  },
];

let pw, exe, server, baseUrl, browser, unavailable;

before(async () => {
  pw = resolvePlaywright({ npx: false });
  exe = findBrowser();
  const why = browserSkipReason({ pw, exe });
  if (why) { unavailable = why; return; }
  await withStepTimeout("ensureDist", () => ensureDist(), 330_000);
  const dist = path.join(REPO_ROOT, "dist");
  server = createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    const fp = path.join(dist, p === "/" ? "index.html" : p);
    if (!existsSync(fp) || statSync(fp).isDirectory()) { res.statusCode = 404; res.end("nf"); return; }
    res.setHeader("content-type", MIME[path.extname(fp).toLowerCase()] ?? "application/octet-stream");
    createReadStream(fp).on("error", () => { res.statusCode = 404; res.end(); }).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await withStepTimeout("chromium.launch", () => pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"], timeout: 45_000 }), 47_000);
  if (SHOTS_DIR) mkdirSync(SHOTS_DIR, { recursive: true });
});

after(async () => {
  await Promise.all([closeBrowser(browser, { force: true }), closeServer(server)]);
});

async function setupFixtureRoutes(page, { inboxPosts, agent = AGENT }) {
  await page.route("**/api/teams*", (r) => r.fulfill({
    json: {
      revision: "msg-menu",
      teams: [{
        id: "vibesquad",
        name: "VibeSquad",
        color: "#b07cf5",
        lanes: [
          { id: "vibesquad", name: agent.title, hub: true, paths: ["VibeSquad"] },
          { id: "riffbot", name: "RiffBot", hub: true, paths: ["VibeSquad"] },
          { id: "bug", name: "Bugs", kind: "bug", bug: true, paths: ["VibeSquad"] },
        ],
        paths: ["VibeSquad"],
      }],
    },
  }));
  await page.route("**/api/auth/status", (r) => r.fulfill({ json: { ok: true, owner: true, role: "owner", hostLabel: "Test PC" } }));
  await page.route("**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } }));
  await page.route("**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, lanEnabled: false } }));
  await page.route("**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } }));
  await page.route(/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: TIMELINE_ENTRIES, hasOlder: false } }));
  await page.route("**/__vibesquad/decisions", (r) => r.fulfill({ json: { ok: true, items: [], count: 0, agentsOk: true, generatedAt: new Date().toISOString() } }));
  await page.route("**/__vibesquad/proposals*", (r) => r.fulfill({ json: { ok: true, proposals: [], items: [] } }));
  await page.route("**/__vibesquad/conference/rooms*", (r) => r.fulfill({ json: { ok: true, rooms: [] } }));
  await page.route("**/__vibesquad/devices*", (r) => r.fulfill({ json: { ok: true, devices: [] } }));
  await page.route("**/__vibesquad/pair/pending*", (r) => r.fulfill({ json: { ok: true, pending: [] } }));
  await page.route("**/__vibesquad/usage*", (r) => r.fulfill({ json: { ok: true, providers: [], totals: {}, windows: [] } }));
  await page.route("**/__vibesquad/council/seats*", (r) => r.fulfill({ json: { ok: true, preamble: "", limits: {}, seats: [] } }));
  await page.route("**/__vibesquad/council/asks*", (r) => r.fulfill({ json: { ok: true, asks: [] } }));
  await page.route("**/api/profiles*", (r) => r.fulfill({ json: { profiles: [], roles: {} } }));
  await page.route("**/__vibesquad/inbox*", async (r) => {
    if (r.request().method() === "POST") {
      const body = r.request().postDataJSON();
      inboxPosts.push(body);
      return r.fulfill({ json: { ok: true, added: [{ id: "idea-1", text: body.text }], cards: [], summary: "parked 1 idea → Inbox" } });
    }
    return r.fulfill({ json: { ok: true, items: [] } });
  });
}

function makeInitScript(extra = "", { agent = AGENT, skin = "final-mock", shell = "v2", vibe = "boring" } = {}) {
  return `try {
    localStorage.setItem("vs.skin", ${JSON.stringify(skin)});
    localStorage.setItem("vs.shell", ${JSON.stringify(shell)});
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.firstRunDone", "1");
    const p = JSON.parse(localStorage.getItem("vs.prefs.v1") || "{}");
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ ...p, "app.theme": "dark", "app.vibe": ${JSON.stringify(vibe)} }));
  } catch {}
  window.__copied = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: (text) => { window.__copied.push(String(text)); return Promise.resolve(); } },
  });
  class FixtureEventSource {
    constructor() {
      setTimeout(() => {
        this.onopen && this.onopen();
        this.onmessage && this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify([agent])} }) });
      }, 0);
    }
    close() {}
  }
  window.EventSource = FixtureEventSource;
  ${extra}`;
}

async function checkMessageUncovered(page, msgLocator, label) {
  const probe = await msgLocator.evaluate((el) => {
    const meta = el.querySelector(".shell-v2-chat-meta, .tl-msg-head");
    const body = el.querySelector(".tl-md p, .tl-md") ?? el;
    const hitPoint = (target, fx = 0.25, fy = 0.5) => {
      if (!target) return { ok: false, reason: "missing target" };
      const r = target.getBoundingClientRect();
      const x = r.left + Math.min(r.width * fx, 80);
      const y = r.top + Math.min(r.height * fy, 12);
      const hit = document.elementFromPoint(x, y);
      const owned = Boolean(hit && el.contains(hit));
      const blocked = Boolean(hit && hit.closest(".tl-actions, .promise-actions, .tl-msg-menu-btn"));
      return {
        ok: owned && !blocked,
        tag: hit?.tagName,
        cls: hit?.className,
        rect: { x: r.left, y: r.top, w: r.width, h: r.height },
      };
    };
    const bodyStyle = getComputedStyle(body);
    return {
      metaHit: hitPoint(meta, 0.15, 0.5),
      textLeftHit: hitPoint(body, 0.1, 0.25),
      textMidHit: hitPoint(body, 0.5, 0.25),
      userSelect: bodyStyle.userSelect,
      floatingCount: el.querySelectorAll(".tl-actions, .promise-actions").length,
      selected: el.getAttribute("data-selected"),
    };
  });
  assert.equal(probe.metaHit.ok, true, `${label}: sender name covered -> ${JSON.stringify(probe.metaHit)}`);
  assert.equal(probe.textLeftHit.ok, true, `${label}: first text line (left) covered -> ${JSON.stringify(probe.textLeftHit)}`);
  assert.equal(probe.textMidHit.ok, true, `${label}: first text line (mid) covered -> ${JSON.stringify(probe.textMidHit)}`);
  assert.notEqual(probe.userSelect, "none", `${label}: message body must allow text selection`);
  assert.equal(probe.floatingCount, 0, `${label}: no floating action bar on phone`);
  assert.equal(probe.selected, null, `${label}: message must not enter selected state on phone`);
}

for (const vp of [{ width: 390, height: 844 }, { width: 360, height: 640 }]) {
  test(`phone chat ${vp.width}x${vp.height}: no floating bar, header ⋯ bottom sheet works, Back closes sheet, selection preserved`, { timeout: 60_000 }, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const inboxPosts = [];
    const context = await browser.newContext({
      viewport: vp,
      deviceScaleFactor: 2,
      colorScheme: "dark",
      hasTouch: true,
      isMobile: true,
      userAgent: ANDROID_UA,
    });
    await context.addInitScript(makeInitScript());
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    try {
      await setupFixtureRoutes(page, { inboxPosts });
      await page.goto("about:blank");
      const appUrl = `${baseUrl}/?team=vibesquad`;
      await page.goto(appUrl, { waitUntil: "domcontentloaded" });
      await page.getByTestId("phone-cockpit").waitFor();
      await page.locator("#shell-v2-phone-tab-chat").tap();

      const msg = page.locator(".tl-assistant").filter({ hasText: TARGET_TEXT }).first();
      await msg.waitFor();
      await msg.scrollIntoViewIfNeeded();

      // Before tap
      await checkMessageUncovered(page, msg, `${vp.width}x${vp.height} before tap`);

      // During pointerdown on message body
      const textBox = await msg.locator(".tl-md p").first().boundingBox();
      await page.mouse.move(textBox.x + 20, textBox.y + 8);
      await page.mouse.down();
      await checkMessageUncovered(page, msg, `${vp.width}x${vp.height} during press`);
      await page.mouse.up();

      // After tap on message body
      await msg.tap({ position: { x: Math.min(textBox.width - 10, 60), y: 12 } });
      await checkMessageUncovered(page, msg, `${vp.width}x${vp.height} after tap`);
      if (SHOTS_DIR && vp.width === 390) {
        await page.screenshot({ path: path.join(SHOTS_DIR, "msg-tapped-390x844.png") });
      }

      // Contextmenu (press-and-hold) on body text is NOT preventDefault'd
      const prevented = await msg.locator(".tl-md p").first().evaluate((el) => {
        const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 });
        el.dispatchEvent(ev);
        return ev.defaultPrevented;
      });
      assert.equal(prevented, false, `${vp.width}x${vp.height}: contextmenu on body text must not preventDefault`);

      // Scrolling shows no floating bar
      await page.locator(".timeline").evaluate((el) => { el.scrollTop = 100; });
      await page.waitForTimeout(80);
      assert.equal(await page.locator(".tl-actions, .promise-actions").count(), 0, `${vp.width}x${vp.height}: scrolling must not show floating action bar`);
      await msg.scrollIntoViewIfNeeded();

      // Header ⋯ button has >=44px touch target
      const menuBtn = msg.getByTestId("tl-msg-menu-btn");
      const btnBox = await menuBtn.boundingBox();
      assert.ok(btnBox && btnBox.width >= 44 && btnBox.height >= 44, `${vp.width}x${vp.height}: ⋯ touch target must be >=44px, got ${JSON.stringify(btnBox)}`);

      // Open sheet -> check no tap-highlight / hover box on ⋯ and all 3 actions present
      const chatUrl = page.url();
      await menuBtn.tap();
      const sheet = page.getByTestId("tl-msg-menu-sheet");
      await sheet.waitFor();
      const tapStyle = await menuBtn.evaluate((el) => {
        const s = getComputedStyle(el);
        return {
          tapHighlight: s.webkitTapHighlightColor,
          bg: s.backgroundColor,
          outlineStyle: s.outlineStyle,
          boxShadow: s.boxShadow,
        };
      });
      assert.equal(tapStyle.tapHighlight, "rgba(0, 0, 0, 0)", `${vp.width}x${vp.height}: ⋯ must disable mobile tap highlight box`);
      assert.equal(tapStyle.bg, "rgba(0, 0, 0, 0)", `${vp.width}x${vp.height}: ⋯ must keep transparent background on tap`);
      assert.equal(tapStyle.outlineStyle, "none", `${vp.width}x${vp.height}: ⋯ must not show focus ring on tap`);
      assert.equal(tapStyle.boxShadow, "none", `${vp.width}x${vp.height}: ⋯ must not show box-shadow on tap`);
      await sheet.getByTestId("tl-msg-menu-copy").waitFor();
      await sheet.getByTestId("tl-msg-menu-apply").waitFor();
      await sheet.getByTestId("tl-msg-menu-park").waitFor();
      const rowIcons = await sheet.evaluate((el) => {
        const ids = ["tl-msg-menu-copy", "tl-msg-menu-apply", "tl-msg-menu-park"];
        return ids.map((id) => {
          const btn = el.querySelector(`[data-testid="${id}"]`);
          const icon = btn?.querySelector(".utility-icon");
          const img = icon?.querySelector(".utility-icon-dark");
          const s = img ? getComputedStyle(img) : null;
          return {
            id,
            kind: icon?.getAttribute("data-utility-icon") ?? null,
            visible: Boolean(img && s?.display !== "none"),
            width: img?.getBoundingClientRect().width ?? 0,
            height: img?.getBoundingClientRect().height ?? 0,
            filter: s?.filter ?? "",
          };
        });
      });
      assert.deepEqual(rowIcons.map((r) => ({ id: r.id, kind: r.kind, visible: r.visible })), [
        { id: "tl-msg-menu-copy", kind: "copy", visible: true },
        { id: "tl-msg-menu-apply", kind: "promise-track", visible: true },
        { id: "tl-msg-menu-park", kind: "park", visible: true },
      ], `${vp.width}x${vp.height}: all 3 sheet rows must show matching UtilityIcons`);
      for (const r of rowIcons) {
        assert.equal(r.width, 16, `${vp.width}x${vp.height}: ${r.id} icon width must be 16px, got ${r.width}`);
        assert.equal(r.height, 16, `${vp.width}x${vp.height}: ${r.id} icon height must be 16px, got ${r.height}`);
        assert.equal(r.filter, rowIcons[0].filter, `${vp.width}x${vp.height}: ${r.id} icon filter (${r.filter}) must match Copy (${rowIcons[0].filter})`);
      }
      assert.match(rowIcons[1].filter, /brightness\(0\)/, `${vp.width}x${vp.height}: Apply icon uses monochrome filter to match Copy/Park`);
      assert.equal(await sheet.locator(".phone-msg-menu-meta > strong").textContent(), "Overlord", `${vp.width}x${vp.height}: sheet header shows sender name`);
      if (SHOTS_DIR && vp.width === 390) {
        await page.screenshot({ path: path.join(SHOTS_DIR, "msg-menu-open-390x844.png") });
      }

      // Back closes sheet only
      await page.goBack();
      await sheet.waitFor({ state: "detached" });
      assert.equal(page.url(), chatUrl, `${vp.width}x${vp.height}: Back closes message sheet and stays on chat`);

      // Keyboard focus-visible shows a single ring on the glyph (none on the 44x44 outer box)
      await page.keyboard.press("Tab");
      await menuBtn.focus();
      const kbStyle = await menuBtn.evaluate((el) => {
        const s = getComputedStyle(el);
        const g = getComputedStyle(el.querySelector(".tl-msg-menu-glyph"));
        return {
          fv: el.matches(":focus-visible"),
          btnOutline: s.outlineStyle,
          btnShadow: s.boxShadow,
          glyphOutline: g.outlineStyle,
          glyphOutlineW: g.outlineWidth,
        };
      });
      assert.equal(kbStyle.fv, true, `${vp.width}x${vp.height}: keyboard focus triggers :focus-visible`);
      assert.equal(kbStyle.btnOutline, "none", `${vp.width}x${vp.height}: outer 44x44 button stays free of outline`);
      assert.equal(kbStyle.btnShadow, "none", `${vp.width}x${vp.height}: outer 44x44 button stays free of box-shadow`);
      assert.notEqual(kbStyle.glyphOutline, "none", `${vp.width}x${vp.height}: glyph keeps visible focus-visible ring for keyboard`);
      assert.equal(kbStyle.glyphOutlineW, "2px", `${vp.width}x${vp.height}: glyph focus-visible ring is 2px`);

      // Copy writes clipboard
      await menuBtn.tap();
      await sheet.waitFor();
      await sheet.getByTestId("tl-msg-menu-copy").tap();
      await sheet.waitFor({ state: "detached" });
      const copied = await page.evaluate(() => window.__copied);
      assert.equal(copied.at(-1), TARGET_TEXT, `${vp.width}x${vp.height}: Copy should write message text to clipboard`);

      // Park calls POST /__vibesquad/inbox
      await menuBtn.tap();
      await sheet.waitFor();
      await sheet.getByTestId("tl-msg-menu-park").tap();
      await sheet.waitFor({ state: "detached" });
      assert.equal(inboxPosts.length, 1, `${vp.width}x${vp.height}: Park should POST to /__vibesquad/inbox`);
      assert.equal(inboxPosts[0].text, TARGET_TEXT, `${vp.width}x${vp.height}: Park payload text matches message`);

      // Apply to Promise opens its sheet, Back closes ApplyToPromiseSheet only
      await menuBtn.tap();
      await sheet.waitFor();
      await sheet.getByTestId("tl-msg-menu-apply").tap();
      const promiseSheet = page.locator("dialog.promise-sheet");
      await promiseSheet.waitFor();
      await page.goBack();
      await promiseSheet.waitFor({ state: "detached" });
      assert.equal(page.url(), chatUrl, `${vp.width}x${vp.height}: Back closes ApplyToPromiseSheet and stays on chat`);
      await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
      await page.goBack();
      assert.equal(page.url(), "about:blank", `${vp.width}x${vp.height}: no dead Back after closing sheet`);

      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
}

test("desktop 1280x800: no ⋯ menu button, hover bar and click-to-select unchanged", { timeout: 60_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const inboxPosts = [];
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    colorScheme: "dark",
  });
  await context.addInitScript(makeInitScript());
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  try {
    await setupFixtureRoutes(page, { inboxPosts });
    await page.goto(`${baseUrl}/?team=vibesquad`, { waitUntil: "domcontentloaded" });
    const msg = page.locator(".tl-assistant").filter({ hasText: TARGET_TEXT }).first();
    await msg.waitFor();
    await msg.scrollIntoViewIfNeeded();

    assert.equal(await page.getByTestId("tl-msg-menu-btn").count(), 0, "desktop must not render phone ⋯ buttons");

    await msg.hover();
    const applyBtn = msg.getByRole("button", { name: "Apply to Promise" });
    await applyBtn.waitFor({ state: "visible" });
    const opacity = await msg.locator(".promise-actions").evaluate((el) => getComputedStyle(el).opacity);
    assert.equal(opacity, "1", "desktop hover should reveal Apply to Promise action bar");

    await msg.click();
    assert.equal(await msg.getAttribute("data-selected"), "true", "desktop click still selects message");
    await msg.getByTestId("tl-copy-msg-btn").waitFor({ state: "visible" });
    await msg.getByRole("button", { name: /Park in Inbox/ }).waitFor({ state: "visible" });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("non-compact phone chat: sheet header shows sender name (not 'Message') and Apply to Promise has icon", { timeout: 60_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const inboxPosts = [];
  const namedAgent = { ...AGENT, id: "rn-phone-noncompact", title: "★ Lead · Atlas Coordinator" };
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    colorScheme: "dark",
    hasTouch: true,
    isMobile: true,
    userAgent: ANDROID_UA,
  });
  await context.addInitScript(makeInitScript("", { agent: namedAgent, skin: "classic", shell: "classic", vibe: "boring" }));
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  try {
    await setupFixtureRoutes(page, { inboxPosts, agent: namedAgent });
    await page.goto(`${baseUrl}/?team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-cockpit").waitFor();
    await page.getByRole("tab", { name: /^Overlord/ }).tap();

    const msg = page.locator(".tl-assistant").filter({ hasText: TARGET_TEXT }).first();
    await msg.waitFor();
    assert.equal(await page.locator(".shell-v2-chat-meta").count(), 0, "confirm non-compact layout is active");
    await msg.scrollIntoViewIfNeeded();
    await msg.getByTestId("tl-msg-menu-btn").tap();
    const sheet = page.getByTestId("tl-msg-menu-sheet");
    await sheet.waitFor();

    const headerText = (await sheet.locator(".phone-msg-menu-meta > strong").textContent())?.trim();
    assert.equal(headerText, "Atlas Coordinator", "non-compact sheet header shows cleaned sender name, not 'Message'");
    assert.notEqual(headerText, "Message");

    const applyIcon = await sheet.getByTestId("tl-msg-menu-apply").locator(".utility-icon").getAttribute("data-utility-icon");
    assert.equal(applyIcon, "promise-track", "non-compact Apply to Promise row shows promise-track icon");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

for (const vp of [{ width: 390, height: 844 }, { width: 320, height: 640 }]) {
  test(`phone chat ${vp.width}x${vp.height}: long sender name wraps/clamps in sheet header without overflow or covered text`, { timeout: 60_000 }, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const inboxPosts = [];
    const LONG_SENDER = "★ Lead · CoordinatorWithAnExtraLongUnbrokenSenderNameForHeaderOverflowVerification2026";
    const EXPECTED_SENDER = "CoordinatorWithAnExtraLongUnbrokenSenderNameForHeaderOverflowVerification2026";
    const longAgent = {
      ...AGENT,
      id: "rn-phone-long-sender",
      title: LONG_SENDER,
      labels: { team: "vibesquad", lane: "bug", role: "lead" },
    };
    const context = await browser.newContext({
      viewport: vp,
      deviceScaleFactor: 2,
      colorScheme: "dark",
      hasTouch: true,
      isMobile: true,
      userAgent: ANDROID_UA,
    });
    await context.addInitScript(makeInitScript("", { agent: longAgent }));
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    try {
      await setupFixtureRoutes(page, { inboxPosts, agent: longAgent });
      await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-phone-long-sender`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("phone-cockpit").waitFor();

      const msg = page.locator(".tl-assistant").filter({ hasText: TARGET_TEXT }).first();
      await msg.waitFor();
      await msg.scrollIntoViewIfNeeded();
      await msg.getByTestId("tl-msg-menu-btn").tap();
      const sheet = page.getByTestId("tl-msg-menu-sheet");
      await sheet.waitFor();
      await sheet.getByTestId("tl-msg-menu-apply").waitFor();

      const metrics = await sheet.evaluate((el) => {
        const head = el.querySelector(".phone-msg-menu-head");
        const meta = el.querySelector(".phone-msg-menu-meta");
        const strong = el.querySelector(".phone-msg-menu-meta > strong");
        const preview = el.querySelector(".phone-msg-menu-preview");
        const closeBtn = el.querySelector(".phone-msg-menu-close");
        const sr = el.getBoundingClientRect();
        const hr = head.getBoundingClientRect();
        const mr = meta.getBoundingClientRect();
        const tr = strong.getBoundingClientRect();
        const pr = preview.getBoundingClientRect();
        const cr = closeBtn.getBoundingClientRect();
        const ss = getComputedStyle(strong);
        const lh = parseFloat(ss.lineHeight) || parseFloat(ss.fontSize) * 1.25;
        const nameHit = document.elementFromPoint(tr.left + 8, tr.top + Math.min(8, tr.height / 2));
        const closeHit = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
        return {
          text: strong.textContent?.trim(),
          docOverflow: document.documentElement.scrollWidth - window.innerWidth,
          sheetOverflow: el.scrollWidth - el.clientWidth,
          metaOverflow: meta.scrollWidth - meta.clientWidth,
          strongRightGap: cr.left - tr.right,
          strongVsSheetRight: sr.right - tr.right,
          previewVsCloseGap: cr.left - pr.right,
          metaVsHeadRight: hr.right - mr.right,
          lineHeight: lh,
          strongHeight: tr.height,
          lineClamp: ss.webkitLineClamp || ss.getPropertyValue("line-clamp"),
          overflowWrap: ss.overflowWrap,
          nameHitOk: Boolean(nameHit && (nameHit === strong || strong.contains(nameHit))),
          closeHitOk: Boolean(closeHit && (closeHit === closeBtn || closeBtn.contains(closeHit))),
          closeSize: { w: cr.width, h: cr.height },
        };
      });

      assert.equal(metrics.text, EXPECTED_SENDER, `${vp.width}x${vp.height}: sheet header renders full sender name text`);
      assert.ok(metrics.docOverflow <= 1, `${vp.width}x${vp.height}: no horizontal doc overflow (${metrics.docOverflow})`);
      assert.ok(metrics.sheetOverflow <= 1, `${vp.width}x${vp.height}: no horizontal sheet overflow (${metrics.sheetOverflow})`);
      assert.ok(metrics.metaOverflow <= 1, `${vp.width}x${vp.height}: no horizontal meta overflow (${metrics.metaOverflow})`);
      assert.ok(metrics.strongRightGap >= -1, `${vp.width}x${vp.height}: sender name must not run under Close button (gap=${metrics.strongRightGap})`);
      assert.ok(metrics.strongVsSheetRight >= 0, `${vp.width}x${vp.height}: sender name stays inside sheet right edge (margin=${metrics.strongVsSheetRight})`);
      assert.ok(metrics.previewVsCloseGap >= -1, `${vp.width}x${vp.height}: preview must not run under Close button (gap=${metrics.previewVsCloseGap})`);
      assert.ok(metrics.strongHeight <= metrics.lineHeight * 2 + 2, `${vp.width}x${vp.height}: sender name clamped to <=2 lines (h=${metrics.strongHeight}, lh=${metrics.lineHeight})`);
      assert.equal(metrics.lineClamp, "2", `${vp.width}x${vp.height}: sender name uses 2-line clamp`);
      assert.equal(metrics.overflowWrap, "anywhere", `${vp.width}x${vp.height}: sender name wraps unbroken tokens`);
      assert.equal(metrics.nameHitOk, true, `${vp.width}x${vp.height}: sender name is uncovered`);
      assert.equal(metrics.closeHitOk, true, `${vp.width}x${vp.height}: Close button is uncovered`);
      assert.ok(metrics.closeSize.w >= 44 && metrics.closeSize.h >= 44, `${vp.width}x${vp.height}: Close button keeps >=44px target`);

      const rowMeta = await msg.evaluate((el) => {
        const meta = el.querySelector(".shell-v2-chat-meta");
        const sender = meta?.querySelector("span");
        const time = meta?.querySelector("time");
        const menu = meta?.querySelector(".tl-msg-menu-btn");
        const ts = time ? getComputedStyle(time) : null;
        const ss = sender ? getComputedStyle(sender) : null;
        const sr = sender?.getBoundingClientRect();
        const tr = time?.getBoundingClientRect();
        const br = menu?.getBoundingClientRect();
        const range = document.createRange();
        if (time) range.selectNodeContents(time);
        const timeRects = time ? [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5) : [];
        const timeLines = new Set(timeRects.map((r) => Math.round(r.top / 4))).size;
        return {
          timeText: time?.textContent?.trim() ?? "",
          timeWhiteSpace: ts?.whiteSpace ?? "",
          timeFlexShrink: ts?.flexShrink ?? "",
          timeLines,
          timeWidth: tr?.width ?? 0,
          senderToTimeGap: sr && tr ? tr.left - sr.right : -1,
          timeToMenuGap: tr && br ? br.left - tr.right : -1,
          senderTextOverflow: ss?.textOverflow ?? "",
          senderWhiteSpace: ss?.whiteSpace ?? "",
          docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        };
      });
      assert.equal(rowMeta.timeWhiteSpace, "nowrap", `${vp.width}x${vp.height}: chat row timestamp must use nowrap`);
      assert.equal(rowMeta.timeFlexShrink, "0", `${vp.width}x${vp.height}: chat row timestamp must not shrink`);
      assert.equal(rowMeta.timeLines, 1, `${vp.width}x${vp.height}: chat row timestamp "${rowMeta.timeText}" must stay on 1 line (got ${rowMeta.timeLines})`);
      assert.ok(rowMeta.timeWidth >= 40, `${vp.width}x${vp.height}: chat row timestamp width looks squeezed (${rowMeta.timeWidth}px)`);
      assert.ok(rowMeta.senderToTimeGap >= 0, `${vp.width}x${vp.height}: sender name overlaps timestamp (gap=${rowMeta.senderToTimeGap})`);
      assert.ok(rowMeta.timeToMenuGap >= -1, `${vp.width}x${vp.height}: timestamp overlaps ⋯ button (gap=${rowMeta.timeToMenuGap})`);
      assert.equal(rowMeta.senderTextOverflow, "ellipsis", `${vp.width}x${vp.height}: long chat row sender must ellipsize`);
      assert.equal(rowMeta.senderWhiteSpace, "nowrap", `${vp.width}x${vp.height}: long chat row sender must stay on 1 line`);
      assert.ok(rowMeta.docOverflow <= 1, `${vp.width}x${vp.height}: document must not overflow horizontally (${rowMeta.docOverflow}px)`);

      if (SHOTS_DIR && (vp.width === 390 || vp.width === 320)) {
        await page.screenshot({ path: path.join(SHOTS_DIR, `msg-menu-long-sender-${vp.width}x${vp.height}.png`) });
      }
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
}
