import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const shotsDir = process.env.VS_TEST_MOCK_FRAME_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "hub-mock-frame", "shots");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const NOW = Date.now();
const iso = (offsetMin) => new Date(NOW + offsetMin * 60_000).toISOString();

const TEAMS_MULTI = {
  ...TEAMS_REGISTRY,
  teams: [
    ...TEAMS_REGISTRY.teams,
    { id: "pixelforge", name: "PixelForge", color: "#4fd6cf", members: [], lanes: [] },
    { id: "starlight", name: "Starlight", color: "#ffc46c", members: [], lanes: [] },
  ],
  folders: [],
};

const SCHEDULER_FIXTURE = {
  projects: {
    vibesquad: { project: "vibesquad", held: false, waveNumber: 4, spendingLimit: { maxUsd: 600, maxTokens: 2_000_000 } },
    pixelforge: { project: "pixelforge", held: false, waveNumber: 2, spendingLimit: { maxUsd: 200, maxTokens: 500_000 } },
    starlight: { project: "starlight", held: false, waveNumber: 1, spendingLimit: { maxUsd: 100, maxTokens: 250_000 } },
  },
  work: [
    { workId: "w-done-1", project: "vibesquad", lane: "vibesquad", state: "done", nextAction: "Project rail folder grouping", updatedAt: iso(-70), spend: { usd: 1.25, tokens: 12000 } },
    { workId: "w-active-1", project: "vibesquad", lane: "vibesquad", state: "active", nextAction: "Shared window frame and chat bar", startedAt: iso(-55), updatedAt: iso(-1), spend: { usd: 4.16, tokens: 45000 } },
    { workId: "w-active-2", project: "pixelforge", lane: "pixelforge", state: "active", nextAction: "Audio loop integration", startedAt: iso(-30), updatedAt: iso(-2), spend: { usd: 1.12, tokens: 10000 } },
  ],
};

function makeRoutes(state) {
  return [
    ["**/api/teams", route => route.fulfill({ json: TEAMS_MULTI })],
    ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, exposedIps: [] } })],
    ["**/__vibesquad/scheduler/**", route => {
      const req = route.request();
      if (req.method() === "GET") {
        return route.fulfill({ json: { ok: true, ...state.scheduler, events: [], pending: {} } });
      }
      return route.fulfill({ json: { ok: true } });
    }],
    ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
    ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
    ["**/__vibesquad/leave?*", route => route.fulfill({ json: { ok: true, projects: [{ id: "vibesquad", keepBuilding: false }] } })],
    ["**/__vibesquad/conference/**", route => route.fulfill({ json: { ok: true, rooms: [] } })],
    ["**/__vibesquad/decisions", route => route.fulfill({
      json: {
        ok: true,
        items: [
          { id: "ny-1", squad: "vibesquad", lane: "vibesquad", kind: "yesno", ask: "Use stepped pixel tiles on the rail?", decides: "Changes rail icon shape", lean: "Yes", alts: ["No"], ts: iso(-15) },
          { id: "ny-2", squad: "pixelforge", lane: "pixelforge", kind: "yesno", ask: "Keep default chat width?", decides: "Sets chat proportion", lean: "Yes", alts: ["No"], ts: iso(-30) },
        ],
      },
    })],
  ];
}

function parseRgb(str) {
  const m = String(str).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
  if (!m) return null;
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
}

function relLum({ r, g, b }) {
  const f = v => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function contrastRatio(fg, bg) {
  const l1 = relLum(fg);
  const l2 = relLum(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

async function waitForChatWidth(page, pred, msg) {
  await page.waitForFunction(pred, null, { timeout: 5_000 }).catch(async err => {
    const w = await page.locator("#shell-v2-overlord-chat").evaluate(el => el.getBoundingClientRect().width).catch(() => null);
    throw new Error(`${msg} (actual chat width: ${w}): ${err.message}`);
  });
}

test("B1 frame with skin OFF is unchanged (no mock ramp/vbar/Full size)", { skip }, async t => {
  mkdirSync(shotsDir, { recursive: true });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRoutes({ scheduler: SCHEDULER_FIXTURE }),
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.timeline.promiseView.v2", "timeline"); localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
      defaultTimeout: 10_000,
    });

    await page.getByTestId("shell-v2-frame").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-skin")), null);
    assert.equal(await page.locator('[data-testid="shell-v2-chat-vbar"]').count(), 0);
    assert.equal(await page.locator('[data-testid="shell-v2-chat-full-toggle"]').count(), 0);
    assert.equal(await page.locator('[data-testid="shell-v2-station-ramp"]').count(), 0);
    assert.equal(await page.locator(".shell-v2-rail-utilities").getByRole("button", { name: "Settings" }).count(), 1);

    // Check cockpit mode with skin off keeps circular rail tiles and Minimize chat
    await page.locator("[data-rail-project='vibesquad']").first().click();
    await page.getByTestId("shell-v2-cockpit-grid").waitFor();
    const borderRadius = await page.locator(".shell-v2-rail-initial").first().evaluate(el => getComputedStyle(el).borderRadius);
    assert.equal(borderRadius, "50%", "skin OFF cockpit rail keeps circular tiles");
    assert.equal(await page.locator(".shell-v2-rail-gear").innerText().then(s => s.trim()), "⚙", "skin OFF cockpit rail keeps gear icon");
    assert.equal(await page.getByRole("button", { name: "Minimize chat" }).count(), 1, "skin OFF keeps Minimize chat button");
    // Regression: skin OFF cockpit Decide badge must stay anchored inside the 66px rail, never clip at viewport right edge (x~1269).
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.waitForTimeout(100);
    const skinOffBadges = await page.evaluate(() => [...document.querySelectorAll(".shell-v2-rail-badge")].map(el => {
      const r = el.getBoundingClientRect();
      return { text: el.textContent?.trim(), left: Math.round(r.left), right: Math.round(r.right), vw: window.innerWidth };
    }));
    for (const b of skinOffBadges) {
      assert.ok(b.left >= 0 && b.right <= 80 && b.right <= b.vw, `skin OFF rail badge "${b.text}" should stay inside left rail, got ${JSON.stringify(b)}`);
    }
    await page.setViewportSize({ width: 1920, height: 1040 });
    await page.waitForTimeout(100);
    await page.screenshot({ path: join(shotsDir, "frame-skin-off-1920.png") });
  });
});

test("B1 frame with skin ON: rail, .win/.ramp, .vbar + Full size, splitter resize, light + plain + screenshots", { skip }, async t => {
  mkdirSync(shotsDir, { recursive: true });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const webFontRequests = [];
    const { page } = await openPage({
      routeHandlers: makeRoutes({ scheduler: SCHEDULER_FIXTURE }),
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.timeline.promiseView.v2", "timeline"); localStorage.setItem("vs.skin", "final-mock"); localStorage.removeItem("vs.plain"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
      defaultTimeout: 10_000,
    });
    page.on("request", req => {
      const u = req.url();
      if (/fonts\.googleapis\.com|fonts\.gstatic\.com/.test(u)) webFontRequests.push(u);
    });

    await page.getByTestId("shell-v2-frame").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-skin")), "final-mock");

    // 1. Single 50px top bar
    const topH = await page.getByTestId("shell-v2-frame").evaluate(el => Math.round(el.getBoundingClientRect().height));
    assert.equal(topH, 50, "top bar should be 50px");

    // 2. 66px project rail on Home with stepped-pixel 44x44 tiles, Settings bottom, no duplicate Decide
    const rail = page.locator(".shell-v2-project-rail");
    await rail.waitFor();
    const railBox = await rail.boundingBox();
    assert.equal(Math.round(railBox.width), 66, "project rail width should be 66px");
    assert.equal(await rail.getByTestId("shell-v2-rail-decide").count(), 0, "no duplicate Decide link on mock rail");
    assert.equal((await rail.locator(".shell-v2-rail-gear").innerText()).trim(), "Settings");
    const tileStyle = await rail.locator(".shell-v2-rail-initial").first().evaluate(el => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height), clipPath: cs.clipPath, font: cs.fontFamily };
    });
    assert.equal(tileStyle.w, 44);
    assert.equal(tileStyle.h, 44);
    assert.match(tileStyle.clipPath, /^polygon\(/, "mock rail tiles use stepped octagon clip-path");
    assert.match(tileStyle.font, /DotGothic16/i);

    // 3. Starfield background on app shell
    const appBg = await page.locator(".boring-app[data-shell='v2']").evaluate(el => getComputedStyle(el).backgroundImage);
    assert.match(appBg, /stars-dark\.png/, "dark mock frame renders starfield");

    // 4. Right chat column: .mock-win + .mock-vbar 28px + ~1/4 width at 1920px + populated Overlord composer
    const vbar = page.getByTestId("shell-v2-chat-vbar");
    await vbar.waitFor();
    assert.equal(await vbar.evaluate(el => Math.round(el.getBoundingClientRect().height)), 28);
    const chatBoxHome = await page.locator("#shell-v2-overlord-chat").boundingBox();
    assert.ok(chatBoxHome.width >= 460 && chatBoxHome.width <= 500, `Home chat width should be ~480px (1/4 of 1920), got ${chatBoxHome.width}`);
    await page.getByRole("textbox", { name: "Message Overlord" }).waitFor();

    // Shot: Home (compare to 00-home.png)
    await page.screenshot({ path: join(shotsDir, "frame-home-dark-1920.png") });

    // 5. Open VibeSquad project -> Timeline station (own locked .fg-win, NO double frame)
    await rail.locator("[data-rail-project='vibesquad']").click();
    await page.getByTestId("shell-v2-cockpit-grid").waitFor();
    await page.locator("#station-tab-timeline").click();
    await page.getByTestId("shell-v2-station-panel").waitFor();
    const isOwnFrame = await page.getByTestId("shell-v2-station-panel").getAttribute("data-mock-own-frame");
    assert.equal(isOwnFrame, "true", "Timeline uses its own locked .fg-win frame with no double chrome");
    assert.equal(await page.getByTestId("shell-v2-station-ramp").count(), 0, "no outer .mock-ramp around Timeline");

    // Active tile has inset double frame
    const activeShadow = await rail.locator("[data-rail-project='vibesquad'] .shell-v2-rail-initial").evaluate(el => getComputedStyle(el).boxShadow);
    assert.match(activeShadow, /inset/, "active rail tile has double inset border");

    // Verify splitter resizes chat column via keyboard, then Enter resets
    const initialChatW = await page.locator("#shell-v2-overlord-chat").evaluate(el => Math.round(el.getBoundingClientRect().width));
    assert.ok(initialChatW >= 450 && initialChatW <= 510, `Timeline chat width should be ~480px (1/4 of 1920), got ${initialChatW}`);
    const splitter = page.locator(".shell-v2-chat-splitter");
    await splitter.focus();
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await waitForChatWidth(page, `document.querySelector('#shell-v2-overlord-chat').getBoundingClientRect().width > ${initialChatW + 40}`, "ArrowLeft widens chat");
    await page.keyboard.press("Enter");
    await waitForChatWidth(page, `Math.abs(document.querySelector('#shell-v2-overlord-chat').getBoundingClientRect().width - ${initialChatW}) < 8`, "Enter resets chat width");
    await splitter.blur();

    // Verify 6px gutter between station window and Overlord chat window
    const gutter = await page.evaluate(() => {
      const station = document.querySelector("[data-testid='shell-v2-station-panel']").getBoundingClientRect();
      const chat = document.querySelector("#shell-v2-overlord-chat").getBoundingClientRect();
      return Math.round(chat.left - station.right);
    });
    assert.ok(gutter >= 5 && gutter <= 7, `station-to-chat gutter should be ~6px, got ${gutter}px`);

    // Dark contrast checks
    const darkContrast = await page.evaluate(() => {
      const vbarEl = document.querySelector("[data-testid='shell-v2-chat-vbar']");
      const titleEl = vbarEl?.querySelector("h2");
      const fullBtn = document.querySelector("[data-testid='shell-v2-chat-full-toggle']");
      return {
        vbarBg: getComputedStyle(vbarEl).backgroundColor,
        titleColor: getComputedStyle(titleEl).color,
        fullBtnColor: getComputedStyle(fullBtn).color,
      };
    });
    assert.ok(contrastRatio(parseRgb(darkContrast.titleColor), parseRgb(darkContrast.vbarBg)) >= 4.5, "dark vbar title contrast >= 4.5:1");
    assert.ok(contrastRatio(parseRgb(darkContrast.fullBtnColor), parseRgb(darkContrast.vbarBg)) >= 4.5, "dark vbar Full size contrast >= 4.5:1");

    // Shot: Timeline dark (compare to 02-timeline.png)
    await page.screenshot({ path: join(shotsDir, "frame-timeline-dark-1920.png") });

    // 6. Full size chat toggle
    const fullToggle = page.getByTestId("shell-v2-chat-full-toggle");
    assert.equal((await fullToggle.innerText()).trim(), "Full size");
    await fullToggle.click();
    assert.equal(await fullToggle.getAttribute("aria-pressed"), "true");
    assert.equal((await fullToggle.innerText()).trim(), "Back to side");
    assert.equal(await page.locator(".shell-v2-cockpit-center").isVisible(), false, "Full size hides center station");
    assert.equal(await rail.isVisible(), true, "Full size keeps 66px project rail visible");
    const fullChatW = await page.locator("#shell-v2-overlord-chat").evaluate(el => Math.round(el.getBoundingClientRect().width));
    assert.ok(fullChatW > 1700, `Full size chat should fill right of rail, got ${fullChatW}`);
    const fullAlign = await page.evaluate(() => {
      const tl = document.querySelector(".shell-v2-right-chat .timeline");
      const user = tl?.querySelector(".tl-user")?.getBoundingClientRect();
      const tool = tl?.querySelector(".shell-v2-chat-tool, .tl-tool")?.getBoundingClientRect();
      return { userLeft: user ? Math.round(user.left) : null, toolLeft: tool ? Math.round(tool.left) : null };
    });
    assert.ok(fullAlign.userLeft !== null && fullAlign.toolLeft !== null && Math.abs(fullAlign.userLeft - fullAlign.toolLeft) <= 2,
      `Full size tool rows must align with the centered 820px column, got ${JSON.stringify(fullAlign)}`);
    await page.mouse.move(10, 10);
    await fullToggle.blur();
    await page.screenshot({ path: join(shotsDir, "frame-chat-full-dark-1920.png") });

    await fullToggle.click();
    assert.equal(await page.locator(".shell-v2-cockpit-center").isVisible(), true, "Back to side restores station");

    // 7. Non-Timeline station gets shared .mock-win / .mock-ramp / 34px subbar
    await page.locator("#station-tab-conference").click();
    await page.getByTestId("shell-v2-station-ramp").waitFor();
    assert.equal(await page.getByTestId("shell-v2-station-ramp").evaluate(el => Math.round(el.getBoundingClientRect().height)), 28);
    assert.equal(await page.getByTestId("shell-v2-station-subbar").evaluate(el => Math.round(el.getBoundingClientRect().height)), 34);
    await page.screenshot({ path: join(shotsDir, "frame-conference-dark-1920.png") });

    // Back to Timeline for Light + Plain shots
    await page.locator("#station-tab-timeline").click();
    await page.getByTestId("feature-gantt").waitFor();

    // 8. Light theme check + contrast + shot
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "light");
    });
    await page.waitForTimeout(100);
    const lightBg = await page.locator(".boring-app[data-shell='v2']").evaluate(el => getComputedStyle(el).backgroundImage);
    assert.match(lightBg, /stars-light\.png/, "light mock frame uses light starfield");
    const lightContrast = await page.evaluate(() => {
      const vbarEl = document.querySelector("[data-testid='shell-v2-chat-vbar']");
      const titleEl = vbarEl?.querySelector("h2");
      const fullBtn = document.querySelector("[data-testid='shell-v2-chat-full-toggle']");
      return {
        vbarBg: getComputedStyle(vbarEl).backgroundColor,
        titleColor: getComputedStyle(titleEl).color,
        fullBtnColor: getComputedStyle(fullBtn).color,
      };
    });
    assert.ok(contrastRatio(parseRgb(lightContrast.titleColor), parseRgb(lightContrast.vbarBg)) >= 4.5, "light vbar title contrast >= 4.5:1");
    assert.ok(contrastRatio(parseRgb(lightContrast.fullBtnColor), parseRgb(lightContrast.vbarBg)) >= 4.5, "light vbar Full size contrast >= 4.5:1");
    await page.screenshot({ path: join(shotsDir, "frame-timeline-light-1920.png") });

    // 9. Plain mode fallback (data-plain="1")
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "dark");
      document.documentElement.setAttribute("data-plain", "1");
    });
    await page.waitForTimeout(100);
    const plainCheck = await page.evaluate(() => {
      const app = document.querySelector(".boring-app[data-shell='v2']");
      const chat = document.querySelector("#shell-v2-overlord-chat");
      const tile = document.querySelector(".shell-v2-rail-initial");
      return {
        appBgImg: getComputedStyle(app).backgroundImage,
        chatBorderImg: getComputedStyle(chat).borderImageSource,
        chatBorderW: getComputedStyle(chat).borderTopWidth,
        tileClip: getComputedStyle(tile).clipPath,
      };
    });
    assert.equal(plainCheck.appBgImg, "none", "plain mode disables starfield");
    assert.equal(plainCheck.chatBorderImg, "none", "plain mode disables 9-slice border-image");
    assert.equal(plainCheck.chatBorderW, "1px", "plain mode uses 1px solid border");
    assert.equal(plainCheck.tileClip, "none", "plain mode removes clip-path on rail tiles");
    await page.screenshot({ path: join(shotsDir, "frame-timeline-plain-1920.png") });

    // 10. 1280x720 dark check: zero clipped rail badges, 50px top bar, 66px rail, 28px vbar
    await page.evaluate(() => {
      document.documentElement.removeAttribute("data-plain");
      document.documentElement.setAttribute("data-theme", "dark");
    });
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.waitForTimeout(200);
    const small = await page.evaluate(() => {
      const vw = window.innerWidth;
      const top = document.querySelector("[data-testid='shell-v2-frame']")?.getBoundingClientRect();
      const railEl = document.querySelector(".shell-v2-project-rail")?.getBoundingClientRect();
      const vbarEl = document.querySelector("[data-testid='shell-v2-chat-vbar']")?.getBoundingClientRect();
      const badges = [...document.querySelectorAll(".shell-v2-rail-badge")].map(el => {
        const r = el.getBoundingClientRect();
        return { text: el.textContent?.trim(), left: Math.round(r.left), right: Math.round(r.right), clipped: r.left < 0 || r.right > vw };
      });
      return { topH: Math.round(top?.height ?? 0), railW: Math.round(railEl?.width ?? 0), vbarH: Math.round(vbarEl?.height ?? 0), badges };
    });
    assert.equal(small.topH, 50, "1280x720 top bar should be 50px");
    assert.equal(small.railW, 66, "1280x720 rail should be 66px");
    assert.equal(small.vbarH, 28, "1280x720 chat vbar should be 28px");
    for (const b of small.badges) {
      assert.equal(b.clipped, false, `1280x720 rail badge "${b.text}" must not clip: ${JSON.stringify(b)}`);
    }
    await page.screenshot({ path: join(shotsDir, "frame-timeline-dark-1280.png") });

    assert.equal(webFontRequests.length, 0, `no web font requests allowed, got: ${webFontRequests.join(", ")}`);
  });
});
