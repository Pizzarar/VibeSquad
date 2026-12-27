// New look: every page has exactly one top bar, and every app banner lives behind a chip in it.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const shotsDir = process.env.VS_TEST_BAR_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "bar-count", "shots");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const LANE_CHAT = "/?demo=1&riff=1&team=vibesquad&lane=ui-bois&agent=demo-lead-ui-bois";
const AGENT_CHAT = "/?demo=1&riff=1&team=vibesquad&agent=demo-art-o";
const BANNERS = [".daemon-status-pill", ".read-only-banner", ".config-warning-banner", ".quota-alert", ".stale-build-banner", ".update-available-banner", ".boring-asleep-bar"];

const routes = (localAccess = "owner") => {
  const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
  return [
    ["**/api/teams", route => route.fulfill({ json: { ...structuredClone(TEAMS_REGISTRY), revision: "rev-1" } })],
    ["**/__vibesquad/health", route => route.fulfill({ json: {
      ok: true, role: localAccess, localAccess, lanEnabled: true, exposedIps: ["192.168.1.20"],
      stale: { behind: 2, built: "abc123", head: "def456" },
    } })],
    ["**/__desktop/updater/status", route => route.fulfill({ json: { currentVersion: "1.0.0", channel: "stable", updateAvailable: true, availableVersion: "9.9.9", downloaded: true, configWarning: "agents.json has an unknown key" } })],
    ["**/__vibesquad/providers/quota-alerts", route => route.fulfill({ json: {
      quotaAlerts: ["claude", "codex"].map(provider => ({ provider, window: "weekly", usedPct: 98, resetsAt })), tripwireAlerts: [],
    } })],
    ["**/__vibesquad/leave?*", route => route.fulfill({ json: { ok: true, projects: [{ id: "vibesquad", keepBuilding: false }] } })],
    ["**/__vibesquad/decisions", route => route.fulfill({ json: { ok: true, items: [
      { id: "ny-test-1", squad: "vibesquad", lane: "vibesquad", kind: "yesno", ask: "Keep one top bar?", decides: "Removes second row", lean: "Yes", alts: ["No"], ts: new Date().toISOString() },
    ] } })],
  ];
};

const init = ({ shell, theme = "dark", plain = false }) => `
  localStorage.setItem("vs.vibePicked", "1");
  localStorage.setItem("vs.skin", "final-mock");
  ${shell ? `localStorage.setItem("vs.shell", ${JSON.stringify(shell)});` : `localStorage.removeItem("vs.shell");`}
  ${plain ? `localStorage.setItem("vs.plain", "1");` : ""}
  localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": ${JSON.stringify(theme)} }));`;

/** Painted, wide, short strips outside every page window, outermost only. */
const readBars = page => page.evaluate(banners => {
  const visible = el => el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const found = [];
  for (const el of document.body.querySelectorAll("*")) {
    if (found.some(bar => bar.contains(el))) continue;
    if (el.closest(".mock-win, .floor-win, [aria-hidden='true'], [popover]") || el.querySelector(".mock-win, .floor-win")) continue;
    const box = el.getBoundingClientRect();
    if (box.width < innerWidth * 0.6 || box.height < 12 || box.height > 120 || box.bottom <= 0 || box.top >= innerHeight || !visible(el)) continue;
    const css = getComputedStyle(el);
    const paints = css.backgroundImage !== "none" || !/^(transparent|rgba\(.*, 0\))$/.test(css.backgroundColor) || Boolean(el.innerText?.trim());
    if (paints) found.push(el);
  }
  return {
    bars: found.map(el => {
      const box = el.getBoundingClientRect();
      return { id: el.dataset.testid || el.className || el.tagName, y: Math.round(box.y), h: Math.round(box.height) };
    }),
    loose: [...document.querySelectorAll(banners)].filter(el => visible(el) && !el.closest("[popover]")).map(el => el.className),
    overflow: document.documentElement.scrollWidth - innerWidth,
  };
}, BANNERS.join(", "));

async function assertOneBar(page, label) {
  await page.getByTestId("shell-v2-frame").waitFor();
  await page.waitForTimeout(150);
  const { bars, loose, overflow } = await readBars(page);
  assert.deepEqual(bars, [{ id: "shell-v2-frame", y: 0, h: 50 }], `${label}: exactly one top bar`);
  assert.deepEqual(loose, [], `${label}: no banner outside a chip`);
  assert.ok(overflow <= 0, `${label}: page scrolls sideways by ${overflow}px`);
  assert.equal(await page.getByTestId("exposed-network-open").isVisible(), true, `${label}: network chip shows`);
  assert.equal(await page.getByTestId("shell-v2-notices").isVisible(), true, `${label}: notices chip shows`);
}

for (const shell of [undefined, "v2"]) {
  for (const width of [1280, 1920, 2560]) {
    test(`one top bar on every page at ${width}, saved shell ${shell ?? "unset (Classic)"}`, { skip }, async t => {
      await withBrowserSession({ signal: t.signal, workTimeoutMs: 240_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
        const { page } = await openPage({
          routeHandlers: routes(), url: baseUrl + "/?demo=1&riff=1&view=home", initScript: init({ shell }), defaultTimeout: 10_000,
          contextOptions: { viewport: { width, height: width === 1280 ? 720 : 1040 }, colorScheme: "dark" },
        });
        await page.getByTestId("shell-v2-notices").waitFor();
        await assertOneBar(page, "home");
        await page.getByTestId("boring-home-view").waitFor();
        for (const [query, shown] of [["view=decisions", "[data-testid='decide-mock-win']"], ["view=return", ".return-mock-frame"], ["focus=usage", ".usage-mock-frame"]]) {
          await page.goto(`${baseUrl}/?demo=1&riff=1&${query}`);
          await page.locator(shown).waitFor();
          await assertOneBar(page, query);
        }

        await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad");
        await page.getByTestId("shell-v2-cockpit-grid").waitFor();
        const tabs = await page.locator("button[id^='station-tab-']:enabled").evaluateAll(els => els.map(el => el.id));
        assert.ok(tabs.length >= 9, `expected every station tab, got ${tabs.join(", ")}`);
        for (const id of tabs) {
          const tab = page.locator(`#${id}`);
          if (!await tab.isVisible()) await page.getByTestId("shell-v2-mock-more-trigger").click();
          await tab.click();
          await page.locator(".shell-v2-station-panel:visible").first().waitFor();
          await assertOneBar(page, id);
        }

        await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad");
        await page.getByTestId("shell-v2-cockpit-grid").waitFor();
        await page.getByTestId("shell-v2-mock-more-trigger").click();
        await page.getByTestId("shell-v2-mock-overview").click();
        await page.locator(".project-mock-frame").waitFor();
        await assertOneBar(page, "project overview");

        for (const [label, url] of [["lane chat", LANE_CHAT], ["agent chat", AGENT_CHAT]]) {
          await page.goto(baseUrl + url);
          await page.locator(".chat-mock-frame").waitFor();
          await assertOneBar(page, label);
          const clipped = await page.locator(".chat-mock-frame [data-testid='boring-topbar'] button").evaluateAll(els => els.filter(el => {
            const box = el.getBoundingClientRect();
            const win = el.closest(".mock-win").getBoundingClientRect();
            return box.width < 20 || box.left < win.left || box.right > win.right;
          }).map(el => el.dataset.testid || el.textContent));
          assert.deepEqual(clipped, [], `${label}: every chat switch fits in the title bar`);
        }
      });
    });
  }
}

test("each chip opens its full text and its actions work", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let installs = 0;
    const { page } = await openPage({
      routeHandlers: [...routes("read-only"), ["**/__desktop/updater/install", route => { installs++; return route.fulfill({ json: { ok: true } }); }]],
      url: baseUrl + LANE_CHAT, initScript: init({ shell: "v2" }), defaultTimeout: 10_000,
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
    });
    const network = page.getByTestId("exposed-network-open");
    await network.click();
    const details = page.getByTestId("exposed-network-details");
    await details.waitFor();
    assert.match(await details.innerText(), /Other devices on your network can open VibeSquad at 192\.168\.1\.20\./);
    await page.keyboard.press("Escape");
    await details.waitFor({ state: "hidden" });

    const chip = page.getByTestId("shell-v2-notices");
    const panel = page.getByTestId("shell-v2-notices-panel");
    await panel.getByTestId("update-available-banner").waitFor({ state: "attached" });
    await chip.focus();
    await page.keyboard.press("Enter");
    await panel.waitFor();
    const text = await panel.innerText();
    for (const want of [/no VibeSquad local token/, /agents\.json has an unknown key/, /2 commits behind \(abc123 → def456\)/, /v9\.9\.9/]) assert.match(text, want);
    assert.equal(await panel.getByTestId("quota-alert").count(), 2);

    await panel.getByTestId("update-restart-btn").click();
    await page.waitForTimeout(100);
    assert.equal(installs, 1, "Restart & Update asks the desktop app once");
    assert.equal(await panel.isVisible(), true);
    await panel.getByTestId("update-later-btn").click();
    await panel.getByTestId("update-available-banner").waitFor({ state: "detached" });
    await panel.locator(".quota-alert-dismiss").first().click();
    await page.waitForFunction(() => document.querySelectorAll(".shell-v2-notice-panel .quota-alert").length === 1);

    await panel.getByRole("button", { name: "Diagnostics" }).click();
    await panel.waitFor({ state: "hidden" });
    await page.locator(".modal, [role='dialog']").filter({ visible: true }).first().waitFor();
    await page.keyboard.press("Escape");

    await chip.click();
    await panel.getByTestId("dismiss-stale-build-btn").click();
    await panel.getByTestId("stale-build-banner").waitFor({ state: "detached" });
    assert.equal(await panel.isVisible(), true, "dismissing one notice keeps the rest open");
    assert.equal(await panel.evaluate(el => el.contains(document.activeElement)), true, "focus stays in the panel after a dismiss");
    await panel.getByRole("button", { name: "Close", exact: true }).click();
    await panel.waitFor({ state: "hidden" });

    await page.getByTestId("dismiss-lan-banner-btn").click();
    await page.getByTestId("exposed-network-banner").waitFor({ state: "detached" });
  });
});

test("dismissing the last notice closes the panel and keeps keyboard focus on the page", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, role: "owner", localAccess: "owner", exposedIps: [], stale: { behind: 1, built: "abc123", head: "def456" } } })],
      ],
      url: baseUrl + LANE_CHAT, initScript: init({ shell: "v2" }), defaultTimeout: 10_000,
      contextOptions: { viewport: { width: 1280, height: 720 }, colorScheme: "dark" },
    });
    const chip = page.getByTestId("shell-v2-notices");
    await chip.click();
    await page.getByTestId("dismiss-stale-build-btn").focus();
    await page.keyboard.press("Enter");
    await chip.waitFor({ state: "detached" });
    assert.equal(await page.getByTestId("shell-v2-notices-panel").isVisible(), false);
    assert.equal(await page.evaluate(() => document.activeElement !== document.body), true, "focus is not lost");
  });
});

test("Wake project: a failure stays in sight beside the button, a success closes the panel", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    for (const theme of ["dark", "light"]) {
      const registry = structuredClone(TEAMS_REGISTRY);
      registry.folders = [{ name: "Resting", asleep: true }];
      const team = registry.teams.find(x => x.id === "vibesquad");
      team.folder = "Resting";
      let fail = true;
      let patches = 0;
      let boxes = 0;
      const { page } = await openPage({
        routeHandlers: [
          ["**/api/teams**", route => {
            if (route.request().method() === "GET") return route.fulfill({ json: { ...registry, revision: "rev-1" } });
            patches++;
            if (fail) return route.fulfill({ status: 500, json: { ok: false, error: "disk is full" } });
            delete team.folder;
            return route.fulfill({ json: { ok: true, ...registry, revision: "rev-2" } });
          }],
          ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, role: "owner", localAccess: "owner", exposedIps: [] } })],
        ],
        url: baseUrl + "/?riff=1&team=vibesquad", initScript: init({ shell: "v2", theme }), defaultTimeout: 10_000,
        contextOptions: { viewport: { width: 1280, height: 720 }, colorScheme: theme },
      });
      page.on("dialog", d => { boxes++; void d.dismiss(); });
      const chip = page.getByTestId("shell-v2-notices");
      const panel = page.getByTestId("shell-v2-notices-panel");
      await chip.click();
      await panel.getByTestId("boring-asleep-wake-btn").click();
      await panel.getByRole("alert").getByText("Could not wake VibeSquad: ").waitFor();
      await page.waitForTimeout(300);
      assert.equal(await panel.getByRole("alert").isVisible(), true, `${theme}: the failure stays with no extra click`);
      assert.equal(patches, 1);
      if (process.env.VS_TEST_WALK_SHOTS) await panel.screenshot({ path: join(process.env.VS_TEST_WALK_SHOTS, `wake-error-${theme}.png`) });
      fail = false;
      await panel.getByTestId("boring-asleep-wake-btn").click();
      await panel.waitFor({ state: "hidden" });
      assert.equal(patches, 2);
      assert.equal(await page.getByTestId("boring-asleep-bar").count(), 0, `${theme}: the project is awake`);
      assert.equal(boxes, 0, "no browser box");
    }
  });
});

test("menus and scrolling still work inside the new page windows", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: routes(), url: baseUrl + "/?demo=1&riff=1&team=vibesquad", initScript: init({ shell: "v2" }), defaultTimeout: 10_000,
      contextOptions: { viewport: { width: 1280, height: 720 }, colorScheme: "dark" },
    });
    await page.getByTestId("shell-v2-mock-more-trigger").click();
    await page.getByTestId("shell-v2-mock-overview").click();
    const project = page.locator(".project-mock-frame");
    await project.getByRole("button", { name: /^Direction/ }).or(project.locator("summary", { hasText: "Direction" })).first().click();
    await page.waitForTimeout(150);
    // Every visible control of whatever opened must be the thing a click there would hit, not cut off by the window.
    const menu = await page.evaluate(() => {
      const items = [...document.querySelectorAll(".project-mock-frame .shell-v2-station-subbar :is([role='menu'], [role='dialog'], [popover], details[open] > :not(summary), .boring-direction-menu, .boring-direction-popover) :is(button, textarea, input)")].filter(el => el.checkVisibility());
      return { count: items.length, cut: items.filter(el => {
        el.scrollIntoView({ block: "nearest" }); // the menu scrolls by itself when it is long
        const box = el.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return !hit || !(el === hit || el.contains(hit));
      }).map(el => el.textContent) };
    });
    assert.ok(menu.count > 0, "the Direction menu opened");
    assert.deepEqual(menu.cut, [], "no Direction control is cut off or covered");
    await page.keyboard.press("Escape");

    const scrolls = async (selector, label) => {
      const moved = await page.locator(selector).first().evaluate(root => [root, ...root.querySelectorAll("*")].some(el => {
        if (el.scrollHeight - el.clientHeight < 40 || !/auto|scroll/.test(getComputedStyle(el).overflowY)) return false;
        const before = el.scrollTop;
        el.scrollTop = before > 20 ? 0 : 9999;
        return el.scrollTop !== before;
      }));
      assert.equal(moved, true, `${label} scrolls inside its window`);
    };
    await scrolls(".project-mock-frame", "Project");
    await page.goto(baseUrl + LANE_CHAT);
    await page.locator(".chat-mock-frame").waitFor();
    await page.waitForTimeout(300);
    await scrolls(".chat-mock-frame", "Chat");
    await page.setViewportSize({ width: 1280, height: 360 });
    await page.goto(baseUrl + "/?demo=1&riff=1&focus=usage");
    await page.locator(".usage-mock-frame").waitFor();
    await page.waitForTimeout(300);
    await scrolls(".usage-mock-frame", "Usage");
  });
});

test("screenshots: every banner on, dark, light, plain and narrow", { skip: skip || (process.env.VS_TEST_BAR_SHOTS ? false : "set VS_TEST_BAR_SHOTS to save pictures") }, async t => {
  mkdirSync(shotsDir, { recursive: true });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 240_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const pages = [["lane-chat", LANE_CHAT], ["return", "/?demo=1&riff=1&view=return"], ["usage", "/?demo=1&riff=1&focus=usage"], ["home", "/?demo=1&riff=1&view=home"], ["project", "/?demo=1&riff=1&team=vibesquad"]];
    const looks = [["dark", 1920, 1040, {}], ["light", 1920, 1040, { theme: "light" }], ["plain", 1920, 1040, { plain: true }], ["dark", 1280, 720, {}], ["dark", 320, 700, {}]];
    for (const [look, width, height, opts] of looks) {
      const { page, context } = await openPage({
        routeHandlers: routes(), url: baseUrl + LANE_CHAT, initScript: init({ shell: "v2", ...opts }), defaultTimeout: 10_000,
        contextOptions: { viewport: { width, height }, colorScheme: opts.theme ?? "dark" },
      });
      for (const [name, url] of pages) {
        await page.goto(baseUrl + url);
        await page.locator(width < 768 ? "body" : "[data-testid='shell-v2-notices']").waitFor();
        if (name === "project" && width > 1090) {
          await page.getByTestId("shell-v2-mock-more-trigger").click();
          await page.getByTestId("shell-v2-mock-overview").click();
        }
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(shotsDir, `${name}-${look}-${width}.png`), animations: "disabled" });
      }
      if (width < 768) { await context.close(); continue; } // phones use the phone shell, which has no top bar or notices chip
      await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad");
      await page.getByTestId("shell-v2-cockpit-grid").waitFor();
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(shotsDir, `cockpit-${look}-${width}.png`), animations: "disabled" });
      await page.goto(baseUrl + LANE_CHAT);
      await page.getByTestId("shell-v2-notices").click();
      await page.waitForTimeout(200);
      await page.screenshot({ path: join(shotsDir, `notices-${look}-${width}.png`), animations: "disabled" });
      await context.close();
    }
  });
});

test("top bar parts never overlap or spill between 601 and 1090px", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: routes(), url: baseUrl + "/?demo=1&riff=1&team=vibesquad", initScript: init({ shell: "v2" }), defaultTimeout: 10_000,
      contextOptions: { viewport: { width: 1090, height: 720 }, colorScheme: "dark" },
    });
    await page.getByTestId("shell-v2-notices").waitFor();
    await page.getByTestId("shell-v2-keep-building").waitFor();
    for (const width of [1090, 1001, 1000, 900, 821, 820, 760, 700, 620, 610, 601]) {
      await page.setViewportSize({ width, height: 720 });
      await page.waitForTimeout(200);
      if (process.env.VS_TEST_BAR_SHOTS) await page.screenshot({ path: join(process.env.VS_TEST_BAR_SHOTS, `bar-${width}.png`), clip: { x: 0, y: 0, width, height: 60 } });
      const { boxes, faults } = await page.getByTestId("shell-v2-frame").evaluate(bar => {
        const parts = [...bar.querySelectorAll(".shell-v2-mock-left > *, .shell-v2-mock-strip > *, .shell-v2-mock-more, .shell-v2-mock-right > *")]
          .filter(el => el.checkVisibility() && el.getBoundingClientRect().width > 1);
        const boxes = parts.map(el => ({ name: el.textContent.trim().slice(0, 24), left: el.getBoundingClientRect().left, right: el.getBoundingClientRect().right }))
          .sort((a, b) => a.left - b.left);
        const faults = boxes.filter((box, i) => box.right > innerWidth || (i > 0 && box.left < boxes[i - 1].right - 1)).map(box => box.name);
        return { boxes, faults };
      });
      assert.ok(boxes.some(box => box.name.startsWith("More")), `${width}: More shows`);
      assert.ok(boxes.some(box => box.name.startsWith("Decide")), `${width}: Decide shows`);
      assert.deepEqual(faults, [], `${width}: ${JSON.stringify(boxes)}`);
    }
  });
});

test("Overlord title says how many agents work in full at 1280, and While you were away has one visible title", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: routes(), url: baseUrl + "/?demo=1&riff=1&team=vibesquad", initScript: init({ shell: "v2" }), defaultTimeout: 10_000,
      contextOptions: { viewport: { width: 1280, height: 720 }, colorScheme: "dark" },
    });
    const lanes = page.locator(".shell-v2-mock-vbar > .shell-v2-right-chat-lanes");
    for (const width of [1280, 1440, 1600, 1700]) {
      await page.setViewportSize({ width, height: 800 });
      await lanes.waitFor();
      await page.waitForTimeout(200);
      const fit = await lanes.evaluate(el => ({ text: el.textContent, need: el.scrollWidth, has: el.clientWidth }));
      assert.match(fit.text, /working$/);
      assert.ok(fit.need <= fit.has, `${width}: ${JSON.stringify(fit)}`);
    }
    await page.goto(baseUrl + "/?demo=1&riff=1&view=return");
    const heading = page.locator(".return-mock-frame h1");
    await heading.waitFor();
    assert.equal(await page.getByRole("heading", { name: "While you were away" }).count(), 1, "screen readers still get the heading");
    assert.ok((await heading.boundingBox()).width <= 1, "the page body does not repeat the window title");
    assert.equal((await page.locator(".return-mock-frame .shell-v2-station-ramp-title").innerText()).trim(), "While you were away");
  });
});

test("Project overview shows Back to Cockpit in the new look and returns to the cockpit (idea-3648)", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    // 601px is the narrowest viewport where the desktop shell mounts (<=600px uses PhoneCockpit).
    for (const [label, viewport] of [["1280", { width: 1280, height: 720 }], ["narrow-601", { width: 601, height: 844 }]]) {
      const { page } = await openPage({
        routeHandlers: routes(), url: baseUrl + "/?demo=1&riff=1&team=vibesquad", initScript: init({ shell: "v2" }), defaultTimeout: 10_000,
        contextOptions: { viewport, colorScheme: "dark" },
      });
      await page.getByTestId("shell-v2-cockpit-grid").waitFor();
      await page.getByTestId("shell-v2-mock-more-trigger").click();
      await page.getByTestId("shell-v2-mock-overview").click();
      await page.locator(".project-mock-frame").waitFor();
      const btn = page.getByTestId("boring-overview-back-cockpit");
      await btn.waitFor({ timeout: 3_000 });
      assert.equal(await btn.isVisible(), true, `${label}: button visible`);
      assert.match(await btn.innerText(), /Back to Cockpit/);
      const fits = await btn.evaluate(el => {
        const b = el.getBoundingClientRect();
        const r = el.closest(".mock-ramp").getBoundingClientRect();
        return b.width > 0 && b.height > 0 && b.left >= r.left - 1 && b.right <= r.right + 1 && b.top >= r.top - 1 && b.bottom <= r.bottom + 1;
      });
      assert.equal(fits, true, `${label}: Back to Cockpit stays inside the title bar`);
      mkdirSync(shotsDir, { recursive: true });
      await page.screenshot({ path: join(shotsDir, `overview-back-cockpit-${label}.png`) });
      await btn.click();
      await page.getByTestId("boring-project-view").waitFor({ state: "hidden", timeout: 5_000 });
      assert.equal(await page.getByTestId("shell-v2-cockpit-grid").isVisible(), true, `${label}: returns to cockpit`);
      await page.close();
    }
  });
});
