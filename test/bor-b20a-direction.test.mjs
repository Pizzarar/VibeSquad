import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("B20a: Overview mounts the owner-gated menu using the existing direction writer", () => {
  const ade = read("src/BoringAde.tsx");
  assert.match(ade, /className="boring-overview-bar">[\s\S]*?<BoringDirectionMenu[^\n]*squadId=\{view.team.id\} direction=\{view.team.direction\}\s+ownerCanEdit=\{ownerCanEdit\} onChange=\{next => saveTeamDirection\(view.team.id, next\)\}/);
  assert.match(read("src/App.tsx"), /ownerCanEdit=\{deviceRole === "owner" && !localReadOnly\}/);
});

test("B20a: opening and switching projects don't call the teams writers or change direction", () => {
  const ade = read("src/BoringAde.tsx");
  const app = read("src/App.tsx");
  const project = ade.slice(ade.indexOf("const openProject = "), ade.indexOf("const isOn = "));
  const select = app.slice(app.indexOf("const onTeam = "), app.indexOf("const onToggleTeamExpand = "));
  assert.match(project, /onSelectSquad\(id\)/);
  assert.match(select, /setTeamId\(id\)/);
  assert.doesNotMatch(project + select, /saveTeam(?:s|Direction)|\bdirection\b/);
});

async function checkHeader(header, selector) {
  const problems = await header.evaluate((root, selector) => {
    const bounds = root.getBoundingClientRect();
    const boxes = [...root.querySelectorAll(selector)].map(el => ({
      el, label: el.textContent.trim(), box: el.getBoundingClientRect(),
    })).filter(({ box }) => box.width && box.height);
    const errors = [];
    for (const [i, { el, label, box }] of boxes.entries()) {
      if (box.left < bounds.left - 1 || box.right > bounds.right + 1 ||
          box.top < bounds.top - 1 || box.bottom > bounds.bottom + 1 ||
          el.scrollWidth > el.clientWidth + 1) errors.push(`clipped ${label}`);
      for (const { label: other, box: b } of boxes.slice(i + 1)) {
        if (Math.min(box.right, b.right) - Math.max(box.left, b.left) > 1 &&
            Math.min(box.bottom, b.bottom) - Math.max(box.top, b.top) > 1) errors.push(`${label} overlaps ${other}`);
      }
    }
    return errors;
  }, selector);
  assert.deepEqual(problems, []);
}

async function checkBadgeContrast(badges) {
  const ratios = await badges.locator(".boring-direction-badge").evaluateAll(elements => {
    const luminance = color => {
      const channels = color.match(/[\d.]+/g).map(value => Number(value) / 255);
      const linear = channels.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
      return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
    };
    return elements.map(element => {
      const { color, backgroundColor } = getComputedStyle(element);
      const [dark, light] = [luminance(color), luminance(backgroundColor)].sort((a, b) => a - b);
      return (light + 0.05) / (dark + 0.05);
    });
  });
  assert.ok(ratios.every(ratio => ratio >= 4.5), `Badge contrast: ${ratios.join(", ")}`);
}

const shotDir = process.env.BOR_B20A_SHOTS;
async function shot(page, width, name) {
  if (shotDir && width === 1920) {
    mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: join(shotDir, name + ".png"), animations: "disabled" });
  }
}

const direction = {
  polishStopped: true,
  releaseFreeze: { commit: "2122d48f", at: "2026-12-15T02:00:00Z", release: "0.4.1" },
  hold: { at: "2026-12-15T02:00:00Z", by: "owner" },
  priority: "push",
  autonomy: "build",
};
const expectedBadges = ["Polish stopped", "Frozen 0.4.1", "Held", "Push"];
const maintainDirection = { priority: "maintain", autonomy: "explore" };
const [project] = TEAMS_REGISTRY.teams;
const registry = { ...TEAMS_REGISTRY, teams: [
  { ...project, direction },
  { ...project, id: "efi", name: "Main Game", direction: maintainDirection, paths: ["Main Game"], lanes: [] },
] };

for (const theme of ["dark", "light"]) {
  test(`B20a: ${theme} Overview and chat fit at 1280×720 and 1920×1080`, { timeout: 240_000 }, async t => {
    const chromium = resolvePlaywright({ npx: false })?.chromium;
    const exe = findBrowser();
    assert.ok(chromium && exe, "B20a requires Playwright and Chromium");
    await withBrowserSession({ signal: t.signal, chromium, exe }, async ({ openPage, baseUrl }) => {
      for (const [width, height] of [[1280, 720], [1920, 1080]]) {
        const writes = [];
        const { context, page } = await openPage({
          url: baseUrl + "/?demo=1&team=vibesquad",
          contextOptions: { viewport: { width, height }, colorScheme: theme },
          initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.vibe":"boring","app.theme":"${theme}"}))`,
          routeHandlers: [
            [/\/(api\/teams|__vibesquad\/teams)(\/|$)/, route => {
              const request = route.request();
              if (request.method() === "GET") return route.fulfill({ json: registry });
              writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
              return route.fulfill({ status: 500, json: { error: "Unexpected team write" } });
            }],
            ["**/__vibesquad/health", route => route.fulfill({ json: { localAccess: "owner" } })],
          ],
        });
        try {
          const header = page.getByTestId("boring-topbar");
          const overview = page.getByTestId("boring-project-view");
          const trigger = overview.getByTestId("boring-direction-menu-btn");
          const badges = header.getByTestId("boring-direction-badges");
          const topItems = ".boring-breadcrumb, .project-tabs, .boring-direction-badge, .boring-topbar-switcher, .boring-topbar-actions";
          const openProject = id => page.getByTestId(`boring-project-header-${id}`).click();

          await page.getByTestId("boring-project-header-efi").waitFor();
          await openProject("vibesquad");
          await badges.getByText("Frozen 0.4.1", { exact: true }).waitFor();
          assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
          assert.deepEqual(await badges.locator(".boring-direction-badge").allTextContents(), expectedBadges);
          await checkBadgeContrast(badges);
          await checkHeader(header, topItems);
          await checkHeader(overview.locator(".boring-overview-bar"), ".boring-overview-tabs > button, .boring-overview-actions button");
          await shot(page, width, `${theme}-overview-closed`);
          assert.equal(await overview.locator(".boring-direction-menu .boring-direction-badge").count(), 0);
          await trigger.click();
          const menu = overview.getByTestId("boring-direction-popover");
          await menu.getByText("Release scope frozen · 0.4.1", { exact: true }).waitFor();
          assert.equal(await menu.getByLabel("Stop polish").isChecked(), true);
          for (const name of ["Push", "Build", "Release hold"]) {
            await menu.getByRole("button", { name, exact: true, pressed: true }).waitFor();
          }
          assert.equal(await menu.locator(".boring-direction-badge").count(), 0);
          const box = await menu.boundingBox();
          assert.ok(box.x >= 0 && box.x + box.width <= width && box.y + box.height <= height);
          assert.equal(await menu.evaluate(el => document.elementFromPoint(el.getBoundingClientRect().x + 4, el.getBoundingClientRect().y + 4) === el), true);
          await shot(page, width, `${theme}-overview-open`);
          await trigger.press("Escape");

          await openProject("efi");
          await badges.waitFor({ state: "detached" });
          await openProject("vibesquad");
          await badges.getByText("Frozen 0.4.1", { exact: true }).waitFor();

          await page.getByTestId("boring-conv-ui-bois").locator(".boring-conv-title").click();
          await page.getByTestId("boring-top-lead").waitFor();
          await page.getByTestId("boring-chat-column").waitFor();
          const held = badges.getByRole("button", { name: "Held", exact: true });
          await held.waitFor();
          await checkHeader(header, topItems);
          await shot(page, width, `${theme}-chat`);
          await held.click();
          await trigger.waitFor();
          assert.deepEqual(await badges.locator(".boring-direction-badge").allTextContents(), expectedBadges);
          assert.deepEqual(writes, []);
          const directions = await page.evaluate(() => JSON.parse(localStorage.getItem("vibesquad.teams"))
            .teams.map(({ id, direction }) => [id, direction]));
          assert.deepEqual(directions, [["vibesquad", direction], ["efi", maintainDirection]]);
        } finally {
          await context.close();
        }
      }
    });
  });
}
