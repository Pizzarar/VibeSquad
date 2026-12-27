import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { newLookTabSearch } from "../src/newLookTab.ts";

// Which page opens first: the owner's Home stays the owner's, a view-only visitor gets the first project's Timeline, and links to the
// old project page's tabs open the pages that replaced them.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const teams = [["vibesquad", "VibeSquad"], ["pixelforge", "PixelForge"]].map(([id, name]) => ({ id, name, color: "#9b72e8", paths: [name], lanes: [{ id, name, hub: true, paths: [name] }] }));
const agents = teams.map(({ id, name }) => ({ id: `rn-${id}`, title: "Overlord", status: "idle", model: "claude-opus-5-6", cwd: `/workspace/${name}`, provider: "claude", labels: { team: id, lane: id, role: "lead" } }));
const card = { id: "card-1", teamId: "vibesquad", laneId: "vibesquad", title: "Quieter chat", text: "Fewer pings.", status: "proposed", createdAt: "2026-12-23T20:00:00Z" };

async function visit(t, { access = "owner", skin = "final-mock", path = "/", viewport = { width: 1440, height: 900 }, timelineView = null }, run) {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: null, defaultTimeout: 10_000, contextOptions: { viewport, colorScheme: "dark" },
      initScript: `
        for (const [key, value] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"]]) localStorage.setItem(key, value);
        ${timelineView ? `localStorage.setItem("vs.timeline.promiseView.v2", ${JSON.stringify(timelineView)});` : ""}
        if (!localStorage.getItem("vs.skin")) localStorage.setItem("vs.skin", ${JSON.stringify(skin)});
        window.EventSource = class { constructor() { setTimeout(() => { this.onopen?.(); this.onmessage?.({ data: ${JSON.stringify(JSON.stringify({ kind: "roster", agents }))} }); }, 0); } close() {} };`,
      routeHandlers: [
        [/\/(__vibesquad|api)\//, route => {
          const { pathname } = new URL(route.request().url());
          const json = pathname.endsWith("/teams") ? { teams, folders: [] }
            : pathname.endsWith("/health") ? { ok: true, localAccess: access, lanEnabled: false, exposedIps: [] }
            : pathname.endsWith("/first-run/status") ? { ready: true, providers: [], git: { installed: true } }
            : pathname.endsWith("/runner/status") ? { enabled: true }
            : pathname.endsWith("/timeline") ? { entries: [], hasOlder: false }
            : pathname.endsWith("/log") ? []
            : pathname.endsWith("/inbox") ? { ok: true, cards: [card] }
            : pathname.includes("/scheduler/") ? { ok: true, projects: {}, work: [], events: [], pending: {} }
            : { ok: true, items: [], projects: [], rooms: [], stages: {} };
          return route.fulfill({ json });
        }],
      ],
    });
    await page.goto(baseUrl + path);
    const at = {
      project: () => page.getByTestId("shell-v2-project").first().innerText(),
      timeline: () => page.locator("#station-tab-timeline[aria-pressed=true]").waitFor(),
      station: id => page.locator(`#station-tab-${id}[aria-pressed=true]`).waitFor(),
      home: () => page.getByTestId("boring-home-view").first(),
      old: () => page.getByTestId("boring-project-view").count(),
      search: () => new URL(page.url()).search,
    };
    await run(page, at);
  });
}

test("old tab links name their new page", () => {
  assert.equal(newLookTabSearch("?team=a&tab=standup"), "?team=a&agent=station%3Atimeline");
  assert.equal(newLookTabSearch("?demo=&team=a&tab=inbox"), "?demo=&team=a&agent=station%3Ainbox");
  for (const search of ["", "?team=a", "?tab=inbox", "?team=a&tab=bogus", "?team=a&tab=toString", "?team=a&agent=x&tab=inbox", "?team=a&slot=bugs&tab=inbox", "?team=a&view=home&tab=inbox"]) {
    assert.equal(newLookTabSearch(search), null, search);
  }
});

for (const path of ["/", "/?view=home", "/?view=return"]) test(`view-only at ${path}: the first project's Timeline, never Home`, { skip }, async t => {
  await visit(t, { access: "read-only", path }, async (page, at) => {
    await at.timeline();
    await page.getByTestId("shell-v2-cockpit-grid").waitFor();
    assert.equal(await at.project(), "VibeSquad");
    assert.equal(await at.home().count(), 0);
    assert.equal(await at.old(), 0);
    // The logo has no Home to open for them.
    await page.getByTestId("shell-v2-wordmark").click();
    await page.waitForTimeout(200);
    assert.equal(await at.home().count(), 0);
    assert.equal(await at.old(), 0);
    // Another project, then Back.
    await page.getByTestId("shell-v2-project").first().click();
    await page.locator("#shell-v2-mock-project-list").getByRole("button", { name: /PixelForge/ }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-project"]').textContent === "PixelForge");
    await page.goBack();
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-project"]').textContent === "VibeSquad");
    assert.equal(await at.home().count(), 0);
    assert.equal(await at.old(), 0);
  });
});

test("the owner still starts on Home, and a station opened from there uses the last used project", { skip }, async t => {
  await visit(t, {}, async (page, at) => {
    await at.home().waitFor();
    assert.equal(await at.project(), "All projects");
    for (const id of ["timeline", "try"]) {
      await page.locator(`#station-tab-${id}`).click();
      await at.station(id);
      assert.equal(await at.project(), "VibeSquad", id);
      assert.equal(await page.getByText("Choose a project to open this station.").count(), 0, id);
      if (id === "timeline") {
        await page.goBack();
        await at.home().waitFor();
        assert.equal(await at.project(), "All projects");
      }
    }
  });
});

test("old tab links: Standup opens the Timeline, Inbox the Inbox page; Back, Forward and ?team= still work", { skip }, async t => {
  await visit(t, { path: "/?team=pixelforge" }, async (page, at) => {
    await at.timeline();
    assert.equal(await at.project(), "PixelForge");
    await page.goto(new URL("/?team=vibesquad&tab=standup", page.url()).href);
    await at.timeline();
    assert.equal(await at.project(), "VibeSquad");
    assert.equal(await at.old(), 0);
    await page.goto(new URL("/?team=vibesquad&tab=inbox", page.url()).href);
    await page.getByTestId("station-inbox-body").waitFor();
    assert.equal(await at.old(), 0);
    assert.equal(at.search(), "?team=vibesquad&agent=station%3Ainbox");
    // An entry the old page left in this tab's history.
    await page.evaluate(() => { history.pushState(null, "", "?team=pixelforge&tab=standup"); history.pushState(null, "", "?team=vibesquad"); history.back(); });
    await at.timeline();
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-project"]').textContent === "PixelForge");
    await page.goBack();
    await page.getByTestId("station-inbox-body").waitFor();
    await page.goForward();
    await at.timeline();
    assert.equal(await at.old(), 0);
  });
});

test("with the Inbox open, Back and Forward to an old Inbox link stay on the Inbox", { skip }, async t => {
  // Starting on the project, the page tabs listen for Back before the app does, so they must not see the old address.
  await visit(t, { path: "/?team=vibesquad" }, async (page, at) => {
    const inbox = page.getByTestId("station-inbox-body");
    await at.timeline();
    const lands = async step => {
      await page.waitForFunction(() => location.search === "?team=vibesquad&agent=station%3Ainbox");
      await page.waitForTimeout(300);
      assert.equal(await inbox.count(), 1, step);
      assert.equal(await page.locator("#station-tab-timeline[aria-pressed=true]").count(), 0, step);
      assert.equal(await at.old(), 0, step);
    };
    // Entries the old page left on both sides of the current one, each still holding its old address.
    await page.evaluate(() => {
      history.pushState(null, "", "?team=vibesquad&tab=inbox");
      history.pushState(null, "", "?team=vibesquad&agent=station%3Ainbox");
      history.pushState(null, "", "?team=vibesquad&tab=inbox");
      history.go(-1);
    });
    await inbox.waitFor();
    await lands("between them");
    await page.goForward();
    await lands("Forward");
    await page.goBack();
    await page.goBack();
    await lands("Back");
  });
});

test("the Inbox page shows a view-only visitor the ideas without the buttons that change them", { skip }, async t => {
  for (const access of ["owner", "read-only"]) await visit(t, { access, path: "/?team=vibesquad&tab=inbox" }, async page => {
    const inbox = page.getByTestId("station-inbox-body");
    await inbox.getByText("Quieter chat").first().waitFor();
    assert.equal(await inbox.getByRole("button", { name: "Archive" }).count(), access === "owner" ? 1 : 0, access);
  });
});

test("Project overview stays in More, and the old look keeps its tabs", { skip }, async t => {
  await visit(t, { path: "/?team=vibesquad" }, async (page, at) => {
    await at.timeline();
    await page.getByRole("button", { name: /^More/ }).or(page.locator("summary", { hasText: "More" })).first().click();
    await page.getByRole("button", { name: "Project overview" }).first().click();
    await page.getByTestId("boring-overview-new-lane-btn").waitFor();
  });
  await visit(t, { skin: "off", path: "/?team=vibesquad&tab=inbox" }, async (page, at) => {
    await page.getByTestId("boring-tab-inbox").waitFor();
    assert.match(at.search(), /tab=inbox/);
  });
});

test("the drawn window icons show no pointer and do not react to the mouse", { skip }, async t => {
  await visit(t, { path: "/?team=vibesquad", viewport: { width: 1920, height: 1000 }, timelineView: "timeline" }, async (page, at) => {
    await at.timeline();
    const icons = page.locator(".mock-win-btns:visible");
    assert.ok(await icons.count() >= 2, "the page's and the chat's");
    for (const icon of await icons.all()) {
      const look = () => icon.evaluate(el => [...el.children].map(child => { const c = getComputedStyle(child); return [c.backgroundColor, c.backgroundImage, c.filter, c.transform, c.opacity, c.boxShadow].join(); }));
      await page.mouse.move(2, 998);
      const before = await look();
      const box = await icon.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForTimeout(200);
      assert.deepEqual(await look(), before);
      assert.match(await page.evaluate(([x, y]) => getComputedStyle(document.elementFromPoint(x, y)).cursor, [box.x + box.width / 2, box.y + box.height / 2]), /^(auto|default)$/);
    }
  });
});
