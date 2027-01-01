import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const [main] = TEAMS_REGISTRY.teams;
const generatedAt = new Date().toISOString();
const direction = { priority: "push", autonomy: "health", hold: { at: generatedAt, by: "owner" } };
const teams = [
  { ...main, direction, lanes: [...main.lanes, { id: "ui-bois", name: "UI Bois", paths: main.paths }] },
  { id: "garden", color: "#3fb950", paths: [], lanes: [] },
];
const projects = [{
  projectId: main.id, name: main.name, status: { running: true, held: true }, decisions: { openCount: 1, recentCount: 1 },
  playable: [{ kind: "version", versionId: "pv_menu", label: "Checkpoint preview", status: "ready", href: "about:blank", createdAt: generatedAt }],
  changes: [{ plan: "docs/PLAN_WORKFLOW.md", entries: [{ at: generatedAt, kind: "pass", text: "Project direction is available in Overview" }] }],
}, {
  projectId: "garden", name: "Garden", status: { running: true }, decisions: { openCount: 0, recentCount: 0 }, playable: [], changes: [],
}];
const items = [{ id: "ask-workflow", squad: main.id, squadName: main.name, lane: "ui-bois",
  ask: "Approve the checkpoint layout?", structured: true, kind: "answer", source: "log", ts: Date.parse(generatedAt) }];
const leaveProject = {
  id: main.id, name: main.name, direction, spendLabel: "No cap recorded",
  lanes: [{ id: "ui-bois", name: "UI Bois", leads: [{ id: "lead", name: "UI Lead" }], proposals: [],
    plans: [{ path: "docs/PLAN_WORKFLOW.md", title: "Workflow", blocks: [{ id: "b20b", title: "Shell overlays", nextGate: "UX review" }] }] }],
};

async function checkTopbar(header) {
  const problems = await header.evaluate(root => {
    const actions = root.querySelector(".boring-topbar-actions");
    const buttons = [...actions.querySelectorAll("button")];
    const expectedLast = "crunch-toggle";
    const errors = [];
    const summary = () => [...root.querySelectorAll(".boring-topbar-lead > *, .boring-topbar-switcher, .boring-topbar-switcher > button, .boring-topbar-actions, .boring-topbar-actions > button")].map(el => [el.textContent.trim().slice(0, 35), Math.round(el.getBoundingClientRect().width)]);
    if (buttons.at(-1)?.dataset.testid !== expectedLast) errors.push("Topbar action order");
    const bounds = root.getBoundingClientRect();
    const middle = bounds.top + bounds.height / 2;
    const row = [...root.querySelectorAll(".project-tabs, .boring-direction-chip, .boring-topbar-switcher > button"), ...buttons]
      .map(el => ({ el, rect: el.getBoundingClientRect() })).sort((a, b) => a.rect.left - b.rect.left);
    for (const [i, { el, rect }] of row.entries()) {
      const name = el.dataset.testid ?? el.textContent.trim();
      if (rect.left < bounds.left || rect.right > bounds.right || rect.top > middle + 1 || rect.bottom < middle - 1 ||
          rect.width === 0 || (i && rect.left < row[i - 1].rect.right - 1)) errors.push(`Overlap, clipping or extra row at ${name}`);
      if (el.scrollWidth > el.clientWidth + 1) errors.push(`Truncated ${name}`);
      if (el.parentElement.matches(".boring-topbar-switcher") && rect.right > el.parentElement.getBoundingClientRect().right + 1) {
        errors.push(`Switcher clips ${name}`);
      }
    }
    return errors.length ? [...errors, summary()] : errors;
  });
  assert.deepEqual(problems, []);
}

async function sweepShellWidths(page, height, t) {
  for (let width = 900; width <= 1500; width += 10) {
    await page.setViewportSize({ width, height });
    const issues = await page.evaluate(() => {
      const errors = [];
      const station = document.querySelector(".boring-station-bar");
      const topbar = document.querySelector(".boring-topbar");
      const selectors = [
        [station, ".station-actions button, .station-breadcrumb [data-testid], .station-home-crumb"],
        [topbar, ".project-tabs button, .boring-direction-chip, .boring-topbar-switcher button, .boring-topbar-actions button"],
      ];
      for (const [bar, selector] of selectors) {
        const bounds = bar.getBoundingClientRect();
        const middle = (bounds.top + bounds.bottom) / 2;
        if (bar.scrollWidth > bar.clientWidth) errors.push(`${bar.className} overflows by ${bar.scrollWidth - bar.clientWidth}px`);
        const controls = [...bar.querySelectorAll(selector)]
          .filter(el => el.getClientRects().length)
          .map(el => ({ el, rect: el.getBoundingClientRect(), name: el.dataset.testid ?? el.textContent.trim() }));
        for (const [i, { el, rect, name }] of controls.entries()) {
          if (rect.width <= 0 || rect.left < bounds.left - 1 || rect.right > bounds.right + 1) errors.push(`${name} is clipped`);
          if (bar === station && (rect.top > middle || rect.bottom < middle)) errors.push(`${name} is off the station row`);
          for (const other of controls.slice(i + 1)) {
            if (Math.min(rect.right, other.rect.right) - Math.max(rect.left, other.rect.left) > 1 &&
                Math.min(rect.bottom, other.rect.bottom) - Math.max(rect.top, other.rect.top) > 1) {
              errors.push(`${name} overlaps ${other.name}`);
            }
          }
          if (el.matches("button") && !el.contains(document.elementFromPoint(
            (rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2))) errors.push(`${name} cannot be clicked`);
        }
        if (bar === station) {
          for (const crumb of bar.querySelectorAll(".station-segment")) {
            if (crumb.getBoundingClientRect().width <= 0) errors.push(`Zero-width breadcrumb: ${crumb.textContent}`);
          }
        }
      }
      return errors;
    });
    assert.deepEqual(issues, [], `${width}px station layout`);
  }
  t.diagnostic("900–1500px in 10px steps (61 layouts)");
}

async function checkContrast(button) {
  const ratio = await button.evaluate(element => {
    const luminance = rgb => {
      const channels = rgb.match(/[\d.]+/g).slice(0, 3).map(value => Number(value) / 255);
      const linear = channels.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
      return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
    };
    const { color } = getComputedStyle(element);
    let surface = element;
    while (surface.parentElement && getComputedStyle(surface).backgroundColor === "rgba(0, 0, 0, 0)") surface = surface.parentElement;
    const { backgroundColor } = getComputedStyle(surface);
    const [dark, light] = [luminance(color), luminance(backgroundColor)].sort((a, b) => a - b);
    return (light + 0.05) / (dark + 0.05);
  });
  assert.ok(ratio >= 4.5, `Text contrast for ${await button.textContent()}: ${ratio}`);
}

for (const theme of ["dark", "light"]) {
  test(`B20b/B20c: ${theme} station navigation, shell overlays and default Home landing`, async t => {
    const chromium = resolvePlaywright({ npx: false })?.chromium;
    const exe = findBrowser();
    assert.ok(chromium && exe, "B20b requires Playwright and Chromium");
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      for (const [width, height] of [[1280, 720], [1440, 900], [1920, 1080]]) {
        const options = {
          defaultTimeout: 8_000,
          contextOptions: { viewport: { width, height }, colorScheme: theme },
          initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.vibe":"boring","app.theme":"${theme}"}))`,
          routeHandlers: [
            [/\/(api\/teams|__vibesquad\/teams)(\/|$)/, route => route.fulfill({ json: { teams, folders: [] } })],
            [/\/api\/storybook\/vibesquad\?probe=1$/, route => route.fulfill({ status: 200 })],
            ["**/__vibesquad/health", route => route.fulfill({ json: { localAccess: "owner" } })],
            ["**/__vibesquad/leave", route => route.fulfill({ json: { projects: [leaveProject] } })],
            [/\/__vibesquad\/return(\?|$)/, route => route.fulfill({ json: { generatedAt, projects } })],
            [/\/__vibesquad\/decisions(\?|$)/, route => route.fulfill({ json: { ok: true, items, agentsOk: true } })],
          ],
        };
        const chat = await openPage({ ...options, url: baseUrl + "/?demo=1&team=vibesquad" });
        let { page } = chat;
        let landing;
        try {
          const shot = async name => {
            const dir = process.env.BOR_B20BC_SHOTS;
            if (!dir) return;
            mkdirSync(dir, { recursive: true });
            const viewport = page.viewportSize();
            await page.screenshot({ path: join(dir, `${theme}-${viewport.width}x${viewport.height}-${name}.png`), animations: "disabled" });
          };
          const header = page.getByTestId("boring-topbar");
          const station = page.getByTestId("boring-station-bar");
          const leave = station.getByTestId("boring-topbar-leave-btn");
          const away = station.getByTestId("boring-topbar-return-btn");
          const project = async name => {
            await page.getByRole("button", { name: "Projects", exact: true }).click();
            await page.locator("#station-projects-list").getByRole("button", { name, exact: true }).click();
          };
          await page.getByRole("button", { name: "Projects", exact: true }).click();
          const gardenName = page.locator("#station-projects-list").getByRole("button", { name: "garden", exact: true });
          assert.equal(await gardenName.getAttribute("title"), "garden");
          await page.keyboard.press("Escape");
          await project(main.name);
          await page.getByTestId("boring-lane-row-ui-bois").locator(".boring-project-lane-head .boring-lane-cell").click();
          for (const id of ["boring-direction-chip", "boring-global-search-btn", "boring-shortcuts-btn", "boring-split-toggle", "boring-details-toggle", "crunch-toggle", "project-controller-flip-btn"]) {
            await header.getByTestId(id).waitFor();
          }
          assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
          await page.evaluate(() => document.fonts.ready);
          await checkTopbar(header);
          await checkContrast(leave);
          await checkContrast(away);
          const count = station.getByTestId("boring-decisions-nav-count");
          await station.getByRole("button", { name: /^Decide, \d+ open(, refresh failed)?$/ }).waitFor();
          assert.match((await count.textContent()).trim(), /^· \d+$/);
          await checkContrast(count);
          await station.getByRole("button", { name: "Search (Ctrl+K)" }).click();
          const palette = page.getByRole("dialog", { name: "Command palette" });
          await palette.waitFor();
          await page.keyboard.press("Escape");
          await palette.waitFor({ state: "hidden" });
          await page.keyboard.press("Control+k");
          await palette.waitFor();
          await page.keyboard.press("Escape");
          await palette.waitFor({ state: "hidden" });
          await shot("topbar");

          const leaveSheet = page.getByRole("dialog", { name: "Before you leave" });
          const returnOverlay = page.getByRole("dialog", { name: "While you were away" });
          const openDialog = async trigger => {
            const more = station.getByRole("button", { name: "More stations" });
            const inOverflow = await more.isVisible();
            if (inOverflow) await more.click();
            await trigger.click();
            return inOverflow ? more : trigger;
          };
          const assertClosed = async (dialog, trigger) => {
            await dialog.waitFor({ state: "hidden" });
            assert.equal(await trigger.evaluate(el => el === document.activeElement), true);
          };
          for (const [trigger, dialog, content, name] of [
            [leave, leaveSheet, main.name, "leave"],
            [away, returnOverlay, "Playable results", "return"],
          ]) {
            let returnFocus = await openDialog(trigger);
            if (name === "return") await dialog.locator("summary").first().waitFor();
            else await dialog.getByRole("heading", { name: content }).first().waitFor();
            const close = dialog.getByRole("button", { name: "Close", exact: true });
            await close.waitFor();
            assert.equal(await close.evaluate(el => el === document.activeElement), true);
            await checkContrast(close);
            if (name === "return") await dialog.locator("summary").first().click();
            await dialog.getByRole("heading", { name: content }).first().waitFor();
            await shot(name);
            await dialog.getByRole("heading", { name: content }).first().click();
            assert.equal(await dialog.isVisible(), true);
            await page.keyboard.press("Escape");
            await assertClosed(dialog, returnFocus);
            returnFocus = await openDialog(trigger);
            await dialog.waitFor();
            await page.mouse.click(2, 2);
            await assertClosed(dialog, returnFocus);
          }
          let returnFocus = await openDialog(away);
          const returnHeader = returnOverlay.locator(".return-view-header");
          await returnHeader.getByRole("heading", { name: "While you were away" }).waitFor();
          await returnHeader.getByRole("button", { name: "Mark as seen" }).waitFor();
          await returnHeader.getByRole("button", { name: "Close" }).click();
          await assertClosed(returnOverlay, returnFocus);
          returnFocus = await openDialog(away);
          assert.equal(await returnOverlay.getAttribute("data-testid"), "boring-return-overlay");
          assert.equal(await returnOverlay.getAttribute("aria-modal"), "true");
          await returnOverlay.getByRole("button", { name: "Decide · 1" }).click();
          // One Decide intentionally moves focus to the Decide heading on navigation instead of back to the trigger.
          await returnOverlay.waitFor({ state: "hidden" });
          const desk = page.getByTestId("boring-decisions-view");
          await desk.waitFor();
          const decideHeading = desk.getByRole("heading", { name: "Decide", exact: true });
          await decideHeading.waitFor();
          await page.waitForFunction(() => document.activeElement?.matches("h1.boring-one-decide-title"));
          returnFocus = await openDialog(away);
          await returnOverlay.getByRole("button", { name: "Garden", exact: true }).click();
          await assertClosed(returnOverlay, returnFocus);
          await page.getByTestId("boring-project-view").waitFor();
          assert.equal(new URL(page.url()).searchParams.get("team"), "garden");
          await header.getByTestId("boring-direction-chip").waitFor({ state: "detached" });
          await checkTopbar(header);

          await station.getByRole("button", { name: "Projects", exact: true }).click();
          const projectsList = station.getByRole("group", { name: "Projects", exact: true });
          await projectsList.getByRole("button", { name: main.name, exact: true }).click();
          await page.waitForURL("**/*team=vibesquad*");
          await page.getByTestId("boring-lane-row-ui-bois").locator(".boring-project-lane-head .boring-lane-cell").click();
          const breadcrumb = station.getByRole("navigation", { name: "Breadcrumb" });
          assert.match(await breadcrumb.innerText(), /Home.*VibeSquad.*UI Bois/is);
          const projectCrumb = breadcrumb.getByTestId("boring-crumb-project");
          if (width === 1280) {
            await header.getByTestId("project-tab-storybook").waitFor();
            await sweepShellWidths(page, height, t);
            await page.setViewportSize({ width: 1000, height });
          }
          await projectCrumb.click();
          await projectsList.getByRole("button", { name: "garden", exact: true }).waitFor();
          await page.keyboard.press("Escape");
          assert.equal(await projectCrumb.evaluate(el => el === document.activeElement), true);
          for (const [stationWidth, scale] of [[width, 1], [900, 1], [720, 1], [601, 1], [640, 1.2], [1280, 1.5], [1280, 2]]) {
            await page.setViewportSize({ width: stationWidth, height });
            await page.evaluate(value => {
              document.documentElement.style.zoom = value;
              document.documentElement.style.setProperty("--vs-ui-scale", value);
            }, scale);
            const layout = await station.evaluate(bar => {
              const actions = bar.querySelector(".station-actions").getBoundingClientRect();
              const crumbs = bar.querySelector(".station-breadcrumb").getBoundingClientRect();
              const main = document.querySelector(".boring-main");
              return {
                height: bar.getBoundingClientRect().height,
                rowOffset: Math.abs((actions.top + actions.bottom) - (crumbs.top + crumbs.bottom)),
                overflow: bar.scrollWidth - bar.clientWidth,
                workspaceWidth: main.getBoundingClientRect().width,
              };
            });
            const dimensions = `${stationWidth}px at ${scale}×: ${JSON.stringify(layout)}`;
            assert.ok(layout.height <= 54 * scale && layout.rowOffset <= 2, dimensions);
            assert.ok(layout.overflow <= 1 && layout.workspaceWidth >= stationWidth - 1, dimensions);
            t.diagnostic(dimensions);
          }
          await page.evaluate(() => {
            document.documentElement.style.zoom = "1";
            document.documentElement.style.setProperty("--vs-ui-scale", "1");
          });
          await page.setViewportSize({ width, height });

          await projectCrumb.click();
          await projectsList.getByRole("button", { name: "garden", exact: true }).click();
          await page.waitForURL("**/*team=garden*");

          // Exercise the desktop component at the breakpoint independently of phone-cockpit routing.
          await page.evaluate(() => Object.defineProperty(window, "innerWidth", {
            configurable: true,
            get: () => Math.max(601, document.documentElement.clientWidth),
          }));
          await page.setViewportSize({ width: 600, height: 720 });
          const more = station.getByRole("button", { name: "More stations" });
          assert.equal(await leave.isVisible(), false);
          await more.click();
          await leave.click();
          await leaveSheet.getByRole("button", { name: "Close" }).click();
          await assertClosed(leaveSheet, more);
          await station.getByRole("button", { name: "Try", exact: true }).click();
          const tryHeading = page.getByRole("heading", { name: "Try", exact: true });
          await tryHeading.waitFor();
          assert.equal(await tryHeading.evaluate(el => el === document.activeElement), true);
          assert.equal(await tryHeading.evaluate(el => getComputedStyle(el.parentElement).outlineStyle), "solid");
          if (width === 1280) await shot("narrow");
          await page.evaluate(() => { delete window.innerWidth; });
          await page.setViewportSize({ width, height });

          landing = await openPage({
            ...options,
            initScript: `${options.initScript}; window.EventSource = class { constructor() { this.readyState = 1; setTimeout(() => { if (this.readyState === 2) return; this.onopen?.(); this.onmessage?.({ data: JSON.stringify({ kind: "connected" }) }); }, 0); } close() { this.readyState = 2; } };`,
            url: baseUrl + "/",
            routes: null,
            routeHandlers: [
              [/\/(api|__vibesquad)\//, route => route.fulfill({ status: 404, json: {} })],
              ...options.routeHandlers,
              ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
            ],
          });
          page = landing.page;
          const home = page.getByTestId("boring-home-view");
          await home.waitFor();
          await page.waitForURL("**/?view=home");
          const openHome = async () => {
            await page.getByRole("button", { name: "Home", exact: true }).click();
            await page.waitForURL("**/?view=home");
            await home.getByRole("heading", { name: "Projects", exact: true }).waitFor();
          };
          await openHome();
          await home.getByTestId("home-project-garden").getByText("Running", { exact: true }).waitFor();
          await shot("home");
          await project(main.name);
          await page.getByTestId("boring-project-view").waitFor();
          const trinity = page.getByTestId("boring-project-trinity");
          for (const room of ["overlord", "riffbot", "bugs"]) await trinity.getByTestId("boring-project-core-" + room).waitFor();
          await trinity.getByTestId("boring-project-core-riffbot").click();
          await home.waitFor({ state: "hidden" });
          await openHome();
          await page.goto(baseUrl + "/");
          await home.waitFor();
          await page.waitForURL("**/?view=home");
          await page.goto(baseUrl + "/?team=garden");
          await page.getByTestId("boring-project-view").waitFor();
          t.diagnostic(`${width}×${height}: topbar, Leave, Return and Home verified`);
        } finally {
          await chat.context.close();
          await landing?.context.close();
        }
      }
    });
  });
}
