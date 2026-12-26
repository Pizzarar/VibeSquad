import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// New look: "Send to" on a station page always opens. When nothing can be sent it says why and offers nobody to send to.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const agents = [
  { id: "rn-overlord", title: "Overlord", lane: "vibesquad", role: "lead" },
  { id: "rn-feature-lead", title: "Feature Lead", lane: "feature", role: "lead" },
].map(({ id, title, lane, role }) => ({ id, title, status: "idle", cwd: "/workspace/VibeSquad", provider: "claude", labels: { team: "vibesquad", lane, role } }));
const teams = [{ id: "vibesquad", name: "VibeSquad", color: "#9b72e8", paths: ["VibeSquad"], lanes: [
  { id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] },
  { id: "feature", name: "Feature", paths: [] },
] }];

const options = (localAccess) => ({
  url: null,
  contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
  defaultTimeout: 10_000,
  initScript: `
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.skin", "final-mock");
    window.EventSource = class {
      constructor() { setTimeout(() => { this.onopen?.(); this.onmessage?.({ data: ${JSON.stringify(JSON.stringify({ kind: "roster", agents }))} }); }, 0); }
      close() {}
    };`,
  routeHandlers: [
    ["**/api/teams", route => route.fulfill({ json: { teams, folders: [] } })],
    [/\/__vibesquad\//, route => {
      const { pathname } = new URL(route.request().url());
      if (pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
      if (pathname.endsWith("/health")) return route.fulfill({ json: { ok: true, role: "owner", localAccess, lanEnabled: false, exposedIps: [] } });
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

async function openMenu(openPage, url, localAccess) {
  const { page } = await openPage(options(localAccess));
  const sent = [];
  page.on("request", request => {
    if (request.method() !== "GET" && /\/agents\/[^/]+\/(input|send|steer|message)/.test(request.url())) sent.push(request.url());
  });
  await page.goto(url);
  const tab = page.locator("#station-tab-usage");
  await tab.click();
  const button = page.getByTestId("shell-v2-station-panel").getByRole("button", { name: /^Send to/ });
  await button.click();
  assert.equal(await button.getAttribute("aria-expanded"), "true");
  return { page, button, sent, menu: page.locator(".shell-v2-station-menu") };
}

for (const [mode, query, access, reason] of [
  ["demo", "?demo=1&riff=1&team=vibesquad", "owner", "This is a demo, so nothing can be sent."],
  ["view only", "?team=vibesquad", "read-only", "This window is view only, so it cannot send messages."],
  ["playtest", "?team=vibesquad", "owner-playtest", "This window is view only, so it cannot send messages."],
]) {
  test(`Send to, ${mode}: the menu opens, gives the reason and cannot send`, { skip }, async t => {
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { button, menu, sent } = await openMenu(openPage, `${baseUrl}/${query}`, access);
      assert.equal((await menu.innerText()).trim(), reason);
      assert.equal(await menu.getByRole("button").count(), 0, "nobody to send to");
      assert.equal(await button.getAttribute("title"), reason);
      await button.click();
      assert.equal(await menu.count(), 0, "pressing again closes it");
      assert.deepEqual(sent, []);
    });
  });
}

test("Send to, owner's window: the same menu lists who can take it", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { button, menu } = await openMenu(openPage, `${baseUrl}/?team=vibesquad`, "owner");
    assert.equal(await menu.getByRole("status").count(), 0);
    assert.equal(await menu.getByRole("button", { name: "Feature", exact: true }).isEnabled(), true);
    assert.equal(await button.getAttribute("title"), null);
  });
});
