// Shell v2 U3 rework checks in the real app: a lift confirmation closes when its target moves, and at 700px every
// unresolved card (77 here) can be found on the Timeline Board, picked and held (the Promise track column went 12-22, idea-3140). Screenshots: $VS_TEST_SHELL_V2_SCREENSHOTS.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const screenshots = process.env.VS_TEST_SHELL_V2_SCREENSHOTS || join(homedir(), ".cache", "vs-test-tmp", "desk-shell-v2");
const pw = resolvePlaywright({ npx: false });
const skip = browserSkipReason({ pw, exe: findBrowser() });

const card = (workId, state, name) => ({ workId, project: "vibesquad", lane: "vibesquad", state, nextAction: name, promiseRef: "proposal:prop-13" });
const crowd = () => [
  card("held-a", "held", "Held A"), card("held-b", "held", "Held B"),
  ...Array.from({ length: 75 }, (_, i) => card(`c${i}`, i % 3 ? "blocked" : "queued", `Card ${i}`)),
];

async function session(t, viewport, work, body, hooks = {}) {
  mkdirSync(screenshots, { recursive: true });
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
    const status = { projects: { vibesquad: { project: "vibesquad", held: false } }, work };
    const writes = [];
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/scheduler/**", route => {
          const request = route.request();
          if (request.method() === "GET") { hooks.onGet?.(status); return route.fulfill({ json: { ok: true, ...status, events: [], pending: {} } }); }
          const { workId } = request.postDataJSON();
          const refusal = hooks.onPost?.(status, workId);
          if (refusal === "readonly") { writes.push(["readonly", workId]); return route.fulfill({ status: 409, json: { ok: false, error: "Classic Desk is read-only for this lane except for holds" } }); }
          if (refusal) { writes.push(["409", workId]); return route.fulfill({ status: 409, json: { ok: false, error: "work cannot be held" } }); }
          const path = new URL(request.url()).pathname.replace("/__vibesquad/scheduler", "");
          writes.push([path, workId]);
          const item = status.work.find(w => w.workId === workId);
          if (item) item.state = path === "/hold" ? "held" : "queued";
          return route.fulfill({ json: { ok: true } });
        }],
        ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
      ],
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport, colorScheme: "light" },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.timeline.view.v2", "waves")`,
      defaultTimeout: 8_000,
    });
    await page.getByTestId("boring-station-bar").waitFor();
    await page.getByTestId("boring-station-bar").getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
    await page.getByTestId("shell-v2-build-timeline").waitFor();
    const stationsMenu = page.locator(".shell-v2-cockpit-stations > summary");
    if (await stationsMenu.isVisible()) await stationsMenu.click();
    await page.locator("#station-tab-timeline").click();
    await page.locator("[data-timeline-card]").first().waitFor();
    await body({ page, writes, id: name => page.getByTestId(name), card: workId => page.locator(`[data-timeline-card="work:${workId}"]`).first() });
  });
}

test("a lift confirmation closes when the selected card changes", { timeout: 90_000, skip }, async t => {
  await session(t, { width: 1440, height: 900 }, crowd().slice(0, 2).concat([card("run", "active", "Running")]), async ({ page, writes, id, card: pick }) => {
    await pick("held-a").click();
    if (!(await id("shell-v2-hold-card").isVisible())) await page.getByText("Navigate", { exact: true }).click();
    await id("shell-v2-hold-card").click();
    assert.match(await id("shell-v2-lift-confirm").innerText(), /Held A/);
    if (await id("shell-v2-hold-card").isVisible()) await page.getByText("Navigate", { exact: true }).click();
    // DOM click: after scrolling, this card can sit under the Board's sticky column head (pointer intercepted; carded separately).
    await pick("held-b").evaluate(node => node.click());
    await id("shell-v2-lift-confirm").waitFor({ state: "detached" });
    // Reopen on B, then pick a card that is not held (scheduler-only row: "Queued for build", not Building, desk99): closed again, nothing sent.
    if (!(await id("shell-v2-hold-card").isVisible())) await page.getByText("Navigate", { exact: true }).click();
    await id("shell-v2-hold-card").click();
    assert.match(await id("shell-v2-lift-confirm").innerText(), /Held B/);
    await pick("run").evaluate(node => node.click());
    await id("shell-v2-lift-confirm").waitFor({ state: "detached" });
    assert.deepEqual(writes, []);
  });
});

test("at 700px the last of 77 cards can be picked on the Timeline Board and held", { timeout: 90_000, skip }, async t => {
  await session(t, { width: 700, height: 844 }, crowd(), async ({ page, writes, id, card: pick }) => {
    const last = pick("c74");
    await last.scrollIntoViewIfNeeded();
    assert.match(await last.innerText(), /Card 74/);
    await last.click();
    if (!(await id("shell-v2-hold-card").isVisible())) await page.getByText("Navigate", { exact: true }).click();
    await page.waitForFunction(() => /Card 74/.test(document.querySelector('[data-testid="shell-v2-hold-card"]')?.getAttribute("aria-label") ?? ""));
    if (!(await id("shell-v2-hold-card").isVisible())) await page.getByText("Navigate", { exact: true }).click();
    await id("shell-v2-hold-card").click();
    await page.getByRole("button", { name: /^Lift hold: Card/ }).waitFor();
    assert.deepEqual(writes, [["/hold", "c74"]]);
  });
});

test("Hold Lane carries on past a card that finished, and holds a sibling that appeared before the action read", { timeout: 90_000, skip }, async t => {
  const lane = [card("first", "queued", "First"), card("second", "queued", "Second")];
  const arm = { on: false };
  await session(t, { width: 1440, height: 900 }, lane, async ({ page, writes, id, card: pick }) => {
    await pick("first").click();
    arm.on = true; // the next scheduler read is the Hold Lane action read
    await page.getByText("Navigate", { exact: true }).click();
    await id("shell-v2-hold-lane").click();
    await page.waitForTimeout(500);
    assert.deepEqual(writes, [["409", "first"], ["/hold", "second"], ["/hold", "sibling"]]);
    assert.equal(await page.locator(".shell-v2-hold-error").count(), 0);
  }, {
    onGet: status => { if (arm.on && !status.work.some(w => w.workId === "sibling")) status.work.push(card("sibling", "queued", "Sibling")); },
    onPost: (status, workId) => { if (workId === "first") { status.work.find(w => w.workId === "first").state = "done"; return true; } return false; },
  });
});

test("at 700px the last card is picked by keyboard (focus, Enter) and becomes the Hold card target", { timeout: 90_000, skip }, async t => {
  await session(t, { width: 700, height: 844 }, crowd(), async ({ page, id, card: pick }) => {
    await pick("c74").focus();
    await page.keyboard.press("Enter");
    if (!(await id("shell-v2-hold-card").isVisible())) await page.getByText("Navigate", { exact: true }).click();
    await page.waitForFunction(() => /Card 74/.test(document.querySelector('[data-testid="shell-v2-hold-card"]')?.getAttribute("aria-label") ?? ""));
  });
});

test("on Home the selected-card caption names the project", { timeout: 90_000, skip }, async t => {
  await session(t, { width: 1440, height: 900 }, [card("a", "queued", "Alpha")], async ({ page, id, card: pick }) => {
    await pick("a").click(); // picked on the Timeline; Home keeps it
    await page.getByText("Navigate", { exact: true }).click();
    await page.locator(".shell-v2-cockpit-menu").getByRole("button", { name: "Home", exact: true }).click();
    await page.waitForFunction(() => /^Card: Alpha/.test(document.querySelector('[data-testid="shell-v2-selection"]')?.textContent ?? ""));
    assert.equal(await id("shell-v2-selection").innerText(), "Card: Alpha · VibeSquad · VibeSquad · queued");
  });
});

test("a Lift refused with a 409 shows the refusal; a Board card picks with Space; focus stays on the Hold button", { timeout: 90_000, skip }, async t => {
  const lane = [card("a", "held", "Alpha"), card("b", "queued", "Beta")];
  await session(t, { width: 1440, height: 900 }, lane, async ({ page, writes, id, card: pick }) => {
    await pick("a").click();
    if (!(await id("shell-v2-hold-card").isVisible())) await page.getByText("Navigate", { exact: true }).click();
    await id("shell-v2-hold-card").click();
    await id("shell-v2-lift-yes").click();
    await page.locator(".shell-v2-hold-error").waitFor();
    assert.match(await page.locator(".shell-v2-hold-error").innerText(), /read-only for this lane/);
    assert.deepEqual(writes, [["readonly", "a"]]);
    await pick("b").focus();
    await page.keyboard.press("Space");
    if (!(await id("shell-v2-hold-card").isVisible())) await page.getByText("Navigate", { exact: true }).click();
    await page.waitForFunction(() => /Beta/.test(document.querySelector('[data-testid="shell-v2-hold-card"]')?.getAttribute("aria-label") ?? ""));
    // Focus returns to the originating control after a successful Hold.
    await id("shell-v2-hold-card").focus();
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: /^Lift hold: Card \(Beta/ }).waitFor();
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "shell-v2-hold-card");
  }, { onPost: (status, workId) => (workId === "a" ? "readonly" : false) });
});
