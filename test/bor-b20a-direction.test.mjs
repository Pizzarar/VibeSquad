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

async function checkHeader(header, selector, allowTruncation = "") {
  const problems = await header.evaluate((root, { selector, allowTruncation }) => {
    const bounds = root.getBoundingClientRect();
    const boxes = [...root.querySelectorAll(selector)].map(el => ({
      el, label: el.textContent.trim(), box: el.getBoundingClientRect(),
    })).filter(({ box }) => box.width && box.height);
    const errors = [];
    for (const [i, { el, label, box }] of boxes.entries()) {
      if (box.left < bounds.left - 1 || box.right > bounds.right + 1 ||
          box.top < bounds.top - 1 || box.bottom > bounds.bottom + 1 ||
          (el.scrollWidth > el.clientWidth + 1 && !(allowTruncation && el.matches(allowTruncation)))) errors.push(`clipped ${label} (${box.width}px box, ${el.scrollWidth}px scroll)`);
      for (const { label: other, box: b } of boxes.slice(i + 1)) {
        if (Math.min(box.right, b.right) - Math.max(box.left, b.left) > 1 &&
            Math.min(box.bottom, b.bottom) - Math.max(box.top, b.top) > 1) errors.push(`${label} overlaps ${other}`);
      }
    }
    return errors;
  }, { selector, allowTruncation });
  assert.deepEqual(problems, []);
}

async function checkContrast(locator) {
  assert.ok(await locator.count());
  const ratios = await locator.evaluateAll(elements => {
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
  assert.ok(ratios.every(ratio => ratio >= 4.5), `Text contrast: ${ratios.join(", ")}`);
}

async function checkChip(chip, signalCount) {
  const result = await chip.locator(".boring-direction-chip-text").evaluate(root => {
    const width = root.getBoundingClientRect().width;
    const candidates = [...root.children];
    const visible = candidates.filter(el => !el.hidden);
    return {
      labels: visible.map(el => el.textContent),
      fits: visible.every(el => el.firstElementChild.getBoundingClientRect().width <= width),
      longestFit: candidates.filter(el => el.firstElementChild.getBoundingClientRect().width <= width).at(-1)?.textContent,
    };
  });
  assert.equal(result.labels.length, 1);
  const [text] = result.labels;
  assert.equal(result.fits, true, `Clipped chip: ${text}`);
  assert.equal(text, result.longestFit);
  const [labels, hidden] = text.split(" +");
  const parts = labels.split(" · ");
  assert.equal(parts[0], "Held");
  assert.equal(Number(hidden ?? 0), signalCount - parts.length);
  return text;
}

const shotDir = process.env.BOR_B20A_SHOTS;
async function shot(page, name) {
  if (shotDir) {
    mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: join(shotDir, name + ".png"), animations: "disabled" });
  }
}

const direction = {
  polishStopped: true,
  releaseFreeze: { commit: "2122d48f", at: "2026-12-15T02:00:00Z", release: "0.4.1" },
  hold: { at: "2026-12-15T02:00:00Z", by: "owner" },
  priority: "push",
  autonomy: "health",
};
const expectedSummary = "VibeSquad direction: Held · Frozen 0.4.1 · Polish stopped · Priority push · Autonomy: Health";
const expectedTitle = expectedSummary + " (Held by owner since Dec 14, 2026, 9:00 PM ET)";
const maintainDirection = { priority: "maintain", autonomy: "explore" };
const [project] = TEAMS_REGISTRY.teams;
const registry = { ...TEAMS_REGISTRY, teams: [
  { ...project, direction },
  { ...project, id: "efi", name: "Main Game", direction: maintainDirection, paths: ["Main Game"], lanes: [] },
] };

for (const theme of ["dark", "light"]) {
  for (const access of ["owner", "read-only"]) {
    test(`B20a: ${theme} ${access} Overview and chat fit at 1280×720 and 1920×1080`, async t => {
      const chromium = resolvePlaywright({ npx: false })?.chromium;
      const exe = findBrowser();
      assert.ok(chromium && exe, "B20a requires Playwright and Chromium");
      await withBrowserSession({ signal: t.signal, workTimeoutMs: 240_000, chromium, exe }, async ({ openPage, baseUrl }) => {
        for (const [width, height] of [[1280, 720], [1920, 1080]]) {
          const writes = [];
          let activeRegistry = registry;
          const { context, page } = await openPage({
            url: baseUrl + "/?demo=1&team=vibesquad",
            contextOptions: { viewport: { width, height }, colorScheme: theme },
            initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.vibe":"boring","app.theme":"${theme}"}))`,
            routeHandlers: [
              [/\/(api\/teams|__vibesquad\/teams)(\/|$)/, route => {
                const request = route.request();
                if (request.method() === "GET") return route.fulfill({ json: activeRegistry });
                writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
                return route.fulfill({ status: 500, json: { error: "Unexpected team write" } });
              }],
              ["**/__vibesquad/health", route => route.fulfill({ json: { localAccess: access } })],
            ],
          });
          try {
            const header = page.getByTestId("boring-topbar");
            const overview = page.getByTestId("boring-project-view");
            const trigger = overview.getByTestId("boring-direction-menu-btn");
            const chip = header.getByTestId("boring-direction-chip");
            const topItems = ".project-tabs, .boring-direction-chip, .boring-direction-summary, .boring-topbar-switcher, .boring-topbar-actions";
            const openProject = async id => {
              await page.getByRole("button", { name: "Projects", exact: true }).click();
              await page.locator("#station-projects-list").getByRole("button", {
                name: activeRegistry.teams.find(team => team.id === id).name, exact: true,
              }).click();
            };
            const lane = page.getByTestId("boring-lane-row-ui-bois").locator(".boring-project-lane-head .boring-lane-cell");
            const openChat = async () => {
              await overview.getByTestId("boring-tab-overview").click();
              const name = await lane.locator(".boring-lane-name").textContent();
              await lane.click();
              await page.getByTestId("boring-top-lead").waitFor();
              await page.getByTestId("boring-chat-column").waitFor();
              return name;
            };
            const shotLabel = access === "owner" && width === 1920 ? theme : `${theme}-${access}-${width}`;
            const crumbs = page.getByTestId("boring-breadcrumb");
            const projectCrumb = crumbs.getByTestId("boring-crumb-project");
            const laneCrumb = crumbs.getByTestId("boring-crumb-lane");
            const checkCrumb = async crumb => assert.ok(await crumb.evaluate(el => el.scrollWidth <= el.clientWidth + 1), `Clipped crumb: ${await crumb.textContent()}`);

            await openProject("vibesquad");
            await trigger.waitFor();
            await chip.waitFor();
            assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
            assert.equal(await chip.getAttribute("aria-label"), expectedTitle);
            assert.equal(await chip.getAttribute("title"), expectedTitle);
            assert.equal(await chip.evaluate(el => el.tagName), "SPAN");
            const overviewText = await checkChip(chip, 5);
            await checkHeader(header, topItems);
            await checkCrumb(projectCrumb);
            await checkHeader(overview.locator(".boring-overview-bar"), ".boring-overview-tabs > button, .boring-overview-actions button");
            await shot(page, `${shotLabel}-overview-closed`);

            await trigger.press("Enter");
            const menu = overview.getByRole("dialog", { name: "Project direction" });
            assert.equal(await trigger.getAttribute("aria-haspopup"), "dialog");
            assert.equal(await trigger.getAttribute("aria-controls"), await menu.getAttribute("id"));
            if (access === "owner") {
              await menu.getByText("Release scope frozen · 0.4.1", { exact: true }).waitFor();
              assert.equal(await menu.getByLabel("Stop polish").isChecked(), true);
              for (const name of ["Push", "Health", "Release hold"]) {
                await menu.getByRole("button", { name, exact: true, pressed: true }).waitFor();
              }
            } else {
              for (const label of ["Held by owner since Dec 14, 2026, 9:00 PM ET", "Polish stopped", "Frozen 0.4.1"]) {
                await menu.getByText(label, { exact: true }).waitFor();
              }
              assert.equal(await menu.locator("button, input, textarea").count(), 0);
              assert.match(await trigger.textContent(), /Owner only/);
              assert.equal(await menu.getByRole("status").textContent(), "Only the owner can change direction.");
              const current = menu.locator(".boring-direction-current");
              assert.deepEqual(await current.allTextContents(), ["Push", "Health"]);
              await checkContrast(current);
              await page.keyboard.press("Tab");
              assert.equal(await menu.evaluate(el => document.activeElement === el), true);
            }
            // idea-2659: the freeze reads "ET" like the hold, never EST/EDT.
            assert.equal(await menu.locator("time").textContent(), "Dec 14, 2026, 9:00 PM ET");
            const box = await menu.boundingBox();
            assert.ok(box.x >= 0 && box.x + box.width <= width && box.y + box.height <= height);
            assert.equal(await menu.evaluate(el => document.elementFromPoint(el.getBoundingClientRect().x + 4, el.getBoundingClientRect().y + 4) === el), true);
            await shot(page, `${shotLabel}-overview-open`);
            await page.keyboard.press("Escape");
            await menu.waitFor({ state: "detached" });
            assert.equal(await trigger.evaluate(el => document.activeElement === el), true);

            const inbox = overview.getByTestId("boring-tab-inbox");
            await inbox.click();
            await chip.waitFor();
            assert.equal(await chip.getAttribute("aria-label"), expectedTitle);
            assert.equal(await chip.getAttribute("title"), expectedTitle);
            assert.equal(await chip.evaluate(el => el.tagName), "SPAN");
            await checkHeader(header, topItems);
            const inboxText = await checkChip(chip, 5);
            await overview.getByTestId("boring-tab-overview").click();
            await openProject("efi");
            await chip.waitFor({ state: "detached" });
            await inbox.click();
            await chip.waitFor({ state: "detached" });
            await overview.getByTestId("boring-tab-overview").click();
            await openProject("vibesquad");
            await chip.waitFor();
            const laneName = await openChat();
            const button = header.getByRole("button", { name: expectedTitle + ". Open project Overview" });
            await button.waitFor();
            const chatHeight = (await header.boundingBox()).height;
            await checkContrast(button);
            await checkHeader(header, topItems, ".boring-topbar-switcher");
            assert.equal(await laneCrumb.textContent(), laneName);
            await checkCrumb(projectCrumb);
            await checkCrumb(laneCrumb);
            const chatText = await checkChip(chip, 5);
            await checkHeader(crumbs, ".boring-crumb-sep, .boring-crumb-btn, .boring-crumb-cur", ".boring-crumb-btn");
            t.diagnostic(`${width}×${height}: chat "${chatText}", Overview "${overviewText}", Idea Inbox "${inboxText}"`);
            await shot(page, `${shotLabel}-chat`);

            await button.click();
            await trigger.waitFor();
            assert.equal(await chip.getAttribute("aria-label"), expectedTitle);
            assert.deepEqual(writes, []);
            const directions = await page.evaluate(() => JSON.parse(localStorage.getItem("vibesquad.teams"))
              .teams.map(({ id, direction }) => [id, direction]));
            assert.deepEqual(directions, [["vibesquad", direction], ["efi", maintainDirection]]);

            activeRegistry = { ...registry, teams: [{ ...project, direction: { hold: direction.hold } }, registry.teams[1]] };
            await page.reload();
            await openProject("vibesquad");
            assert.equal(await checkChip(chip, 1), "Held");
            await inbox.click();
            await chip.waitFor();
            assert.equal(await checkChip(chip, 1), "Held");
            await openChat();
            assert.equal(await checkChip(chip, 1), "Held");
            t.diagnostic(`${width}×${height} hold-only: chat "Held", Idea Inbox "Held"`);

            activeRegistry = { ...registry, teams: [{ ...project, direction: maintainDirection }, registry.teams[1]] };
            await page.reload();
            await openProject("vibesquad");
            await openChat();
            await chip.waitFor({ state: "detached" });
            assert.equal((await header.boundingBox()).height, chatHeight, "Chat header height must match the no-signal baseline");
          } finally {
            await context.close();
          }
        }
      });
    });
  }
}
