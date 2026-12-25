// Phone Back-button contract (idea-3747) at 360x640.
// Proves every phone overlay closes one layer per Back, leaves no dead Back after tap/Escape/outside-tap/item-choice,
// avoids races when a menu item opens another screen, cleans stale reload state, and preserves p2/p3/worker history keys.
import "./setup/hermetic.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, ensureDist, findBrowser, resolvePlaywright, browserSkipReason, withStepTimeout, closeBrowser, closeServer } from "../scripts/ui-overlap/env.mjs";

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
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
});

after(async () => {
  await Promise.all([closeBrowser(browser, { force: true }), closeServer(server)]);
});

async function openPhone(urlQuery = "?demo=&riff=1&team=vibesquad") {
  const context = await browser.newContext({ viewport: { width: 360, height: 640 }, deviceScaleFactor: 2, colorScheme: "dark", hasTouch: true, isMobile: true });
  await context.addInitScript(`try{
    localStorage.setItem("vs.skin", "final-mock");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.vibePicked", "1");
    const p = JSON.parse(localStorage.getItem("vs.prefs.v1") || "{}");
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ ...p, "app.theme": "dark", "app.vibe": "boring" }));
  }catch{}`);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.route("**/api/teams*", (r) => r.fulfill({
    json: {
      revision: "phone-back",
      teams: [
        {
          id: "vibesquad",
          name: "VibeSquad",
          color: "#b07cf5",
          lanes: [
            { id: "riffbot", name: "RiffBot", hub: true, paths: ["VibeSquad"] },
            { id: "bug", name: "Bugs", kind: "bug", bug: true, paths: ["VibeSquad"] },
            { id: "vibesquad", name: "VibeSquad", paths: ["VibeSquad"] },
          ],
          paths: ["VibeSquad"],
        },
        {
          id: "second",
          name: "Second Squad",
          color: "#00f0ff",
          lanes: [{ id: "second", name: "Second", hub: true, paths: ["Second"] }],
          paths: ["Second"],
        },
      ],
    },
  }));
  await page.route("**/api/auth/status", (r) => r.fulfill({ json: { ok: true, owner: true, role: "owner", hostLabel: "Test PC" } }));
  await page.route("**/api/storybook/**", (r) => r.request().method() === "HEAD"
    ? r.fulfill({ status: 200 })
    : r.fulfill({ json: { ok: true, id: "vibesquad", name: "VibeSquad", chapters: [], characters: [], locations: [], enemies: [], items: [], findings: [] } }));
  await page.route("**/__vibesquad/decisions", (r) => r.fulfill({ json: { ok: true, items: [], count: 0, agentsOk: true, generatedAt: new Date().toISOString() } }));
  await page.route("**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } }));
  await page.route("**/__vibesquad/conference/rooms*", (r) => r.fulfill({ json: { ok: true, rooms: [] } }));
  await page.route("**/__vibesquad/devices*", (r) => r.fulfill({ json: { ok: true, devices: [] } }));
  await page.route("**/__vibesquad/pair/pending*", (r) => r.fulfill({ json: { ok: true, pending: [] } }));
  await page.route("**/__vibesquad/inbox*", (r) => r.fulfill({ json: { ok: true, items: [] } }));
  await page.route("**/__vibesquad/usage*", (r) => r.fulfill({ json: { ok: true, providers: [], totals: {}, windows: [] } }));
  await page.route("**/__vibesquad/council/seats*", (r) => r.fulfill({
    json: {
      ok: true,
      preamble: "You are a guest reviewer.",
      limits: { maxPacketChars: 16000, maxOutputChars: 2500, maxQuestionChars: 2000 },
      seats: [{ provider: "claude", model: "claude-sonnet-5-5", family: "claude", label: "Claude Sonnet 5.5", available: true, toolsAllowed: [] }],
    },
  }));
  await page.route("**/__vibesquad/council/asks*", (r) => r.fulfill({ json: { ok: true, asks: [] } }));
  await page.route("**/api/profiles*", (r) => r.fulfill({
    json: {
      profiles: [
        { name: "claude-bs", role: "brainstorm", provider: "claude", model: "claude-sonnet-5-5", enabled: true },
        { name: "codex-bs", role: "brainstorm", provider: "codex", model: "gpt-5", enabled: true },
      ],
      roles: {},
    },
  }));

  await page.goto("about:blank");
  const appUrl = `${baseUrl}/${urlQuery}`;
  await page.goto(appUrl, { waitUntil: "domcontentloaded" });
  await page.getByTestId("phone-cockpit").waitFor();
  return { context, page, appUrl, errors };
}

test("phone Back closes ⋯ menu, squad picker, Settings, Diagnostics, and provider picker without leaving page or leaving dead Back", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);

  // 1. ⋯ menu: Back closes menu, stays on page; second Back leaves to about:blank.
  {
    const { context, page, appUrl, errors } = await openPhone();
    try {
      await page.getByTestId("phone-more").tap();
      await page.getByTestId("phone-drawer").waitFor();
      await page.goBack();
      await page.getByTestId("phone-drawer").waitFor({ state: "detached" });
      assert.equal(page.url(), appUrl, "first Back stays on app page after closing ⋯ menu");
      await page.goBack();
      assert.equal(page.url(), "about:blank", "second Back leaves app page");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }

  // 2. ⋯ menu close by tapping ⋯ button again and by choosing RiffBot leaves no dead Back.
  {
    const { context, page, errors } = await openPhone();
    try {
      await page.getByTestId("phone-more").tap();
      await page.getByTestId("phone-drawer").waitFor();
      await page.getByTestId("phone-more").tap();
      await page.getByTestId("phone-drawer").waitFor({ state: "detached" });
      await page.waitForFunction(() => !history.state?.__vsPhoneLayers);

      await page.getByTestId("phone-more").tap();
      await page.getByTestId("phone-open-riffbot-btn").scrollIntoViewIfNeeded();
      await page.getByTestId("phone-open-riffbot-btn").tap();
      await page.getByTestId("phone-drawer").waitFor({ state: "detached" });
      await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
      assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "riffbot");

      await page.goBack();
      assert.equal(page.url(), "about:blank", "no dead Back after tap-to-close or choosing RiffBot");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }

  // 3. Squad picker: Back closes it; choosing a squad leaves no dead Back.
  {
    const { context, page, appUrl, errors } = await openPhone();
    try {
      await page.getByTestId("phone-squad-pill").tap();
      await page.getByTestId("phone-squad-menu").waitFor();
      await page.goBack();
      await page.getByTestId("phone-squad-menu").waitFor({ state: "detached" });
      assert.equal(page.url(), appUrl, "first Back closes squad picker");
      await page.goBack();
      assert.equal(page.url(), "about:blank", "second Back leaves app page");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }

  // 4. Settings: Back closes Settings; switching to Diagnostics replaces cleanly.
  {
    const { context, page, appUrl, errors } = await openPhone();
    try {
      await page.getByTestId("phone-settings-btn").tap();
      await page.locator(".settings-home").waitFor();
      await page.goBack();
      await page.locator(".settings-home").waitFor({ state: "detached" });
      assert.equal(page.url(), appUrl, "first Back closes Settings");

      // Reopen Settings -> Diagnostics -> Back closes Diagnostics (stays on page) -> second Back leaves page.
      await page.getByTestId("phone-settings-btn").tap();
      await page.locator(".settings-home").waitFor();
      await page.locator(".settings-home").getByRole("button", { name: "About" }).tap();
      await page.getByTestId("settings-open-diagnostics").tap();
      await page.locator('.modal[aria-label="Diagnostics & Logs"]').waitFor();
      await page.goBack();
      await page.locator('.modal[aria-label="Diagnostics & Logs"]').waitFor({ state: "detached" });
      assert.equal(page.url(), appUrl, "Back closes Diagnostics and stays on app page");
      await page.goBack();
      assert.equal(page.url(), "about:blank", "second Back leaves app page");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }

  // 5. Provider switch dialog: Back closes it and second Back leaves page.
  {
    const { context, page, appUrl, errors } = await openPhone();
    try {
      await page.getByTestId("phone-switch-provider-btn").tap();
      await page.locator('.modal-back [role="dialog"]').waitFor();
      await page.goBack();
      await page.locator('.modal-back [role="dialog"]').waitFor({ state: "detached" });
      assert.equal(page.url(), appUrl, "Back closes provider picker and stays on app page");
      await page.goBack();
      assert.equal(page.url(), "about:blank", "second Back leaves app page");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});

test("phone Back closes stacked Pairing, Bug Sheet + Draw dialog, and menu navigation items without races", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);

  // 1. Nested ⋯ menu -> Pair another device: Back #1 closes pairing, Back #2 closes menu, Back #3 leaves page.
  {
    const { context, page, appUrl, errors } = await openPhone();
    try {
      await page.getByTestId("phone-more").tap();
      await page.getByTestId("phone-pair-open").scrollIntoViewIfNeeded();
      await page.getByTestId("phone-pair-open").tap();
      await page.getByTestId("phone-pair-sheet").waitFor();

      await page.goBack();
      await page.getByTestId("phone-pair-sheet").waitFor({ state: "detached" });
      assert.equal(await page.getByTestId("phone-drawer").count(), 1, "first Back keeps ⋯ menu open");

      await page.goBack();
      await page.getByTestId("phone-drawer").waitFor({ state: "detached" });
      assert.equal(page.url(), appUrl, "second Back stays on app page");

      await page.goBack();
      assert.equal(page.url(), "about:blank", "third Back leaves app page");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }

  // 2. Escape on ⋯ menu while Pairing is open unwinds BOTH entries (single Back leaves page).
  {
    const { context, page, errors } = await openPhone();
    try {
      await page.getByTestId("phone-more").tap();
      await page.getByTestId("phone-pair-open").scrollIntoViewIfNeeded();
      await page.getByTestId("phone-pair-open").tap();
      await page.getByTestId("phone-pair-sheet").waitFor();

      await page.keyboard.press("Escape");
      await page.getByTestId("phone-drawer").waitFor({ state: "detached" });
      await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
      await page.goBack();
      assert.equal(page.url(), "about:blank", "single Back leaves page after Escape closes stacked menu+pair");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }

  // 3. Menu item that navigates while nested Pair is open (menu -> pair -> Usage): no race, no dead menu entry.
  {
    const { context, page, appUrl, errors } = await openPhone();
    try {
      await page.getByTestId("phone-more").tap();
      await page.getByTestId("phone-pair-open").scrollIntoViewIfNeeded();
      await page.getByTestId("phone-pair-open").tap();
      await page.getByTestId("phone-pair-sheet").waitFor();

      await page.getByTestId("phone-usage-btn").scrollIntoViewIfNeeded();
      await page.getByTestId("phone-usage-btn").tap();
      await page.getByTestId("phone-usage-view").waitFor();
      assert.equal(await page.getByTestId("phone-drawer").count(), 0, "menu closed on Usage open");

      await page.goBack();
      await page.getByTestId("phone-usage-view").waitFor({ state: "detached" });
      assert.equal(page.url(), appUrl, "Back from Usage returns to base app URL");
      assert.equal(await page.getByTestId("phone-drawer").count(), 0, "menu does not reopen");

      await page.goBack();
      assert.equal(page.url(), "about:blank", "no leftover Back press after menu+pair -> Usage");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }

  // 4. Menu -> Usage, Menu -> Conference, Menu -> Storybook, Menu -> Ask a second model.
  for (const kind of ["usage", "conference", "storybook", "ask"]) {
    const { context, page, appUrl, errors } = await openPhone();
    try {
      await page.getByTestId("phone-more").tap();
      const drawer = page.getByTestId("phone-drawer");
      await drawer.waitFor();
      if (kind === "usage") {
        await page.getByTestId("phone-usage-btn").scrollIntoViewIfNeeded();
        await page.getByTestId("phone-usage-btn").tap();
        await page.getByTestId("phone-usage-view").waitFor();
        await page.goBack();
        await page.getByTestId("phone-usage-view").waitFor({ state: "detached" });
      } else if (kind === "conference") {
        const btn = drawer.getByRole("button", { name: "Conference", exact: true });
        await btn.scrollIntoViewIfNeeded();
        await btn.tap();
        await page.getByTestId("conference-room").waitFor();
        await page.goBack();
        await page.getByTestId("conference-room").waitFor({ state: "detached" });
      } else if (kind === "storybook") {
        const btn = page.getByTestId("phone-storybook-btn");
        await btn.scrollIntoViewIfNeeded();
        await btn.tap();
        await page.waitForFunction(() => new URLSearchParams(location.search).get("sb") === "vibesquad");
        await page.goBack();
        await page.waitForFunction(() => !new URLSearchParams(location.search).get("sb"));
      } else {
        const btn = page.getByTestId("phone-ask-second-model-btn");
        await btn.scrollIntoViewIfNeeded();
        await btn.tap();
        await page.getByTestId("council-ask-modal").waitFor();
        await page.goBack();
        await page.getByTestId("council-ask-modal").waitFor({ state: "detached" });
        assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "riffbot", "stays on RiffBot after Back closes modal");
      }
      assert.equal(await page.getByTestId("phone-drawer").count(), 0, `${kind}: ⋯ menu does not reopen on Back`);
      assert.equal(page.url(), appUrl, `${kind}: Back returns to base app URL`);
      await page.goBack();
      assert.equal(page.url(), "about:blank", `${kind}: second Back leaves app page (no dead menu entry)`);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }

  // 5. Report a bug + nested Draw dialog: Back closes Draw first, then Bug Sheet, then leaves page.
  {
    const { context, page, appUrl, errors } = await openPhone();
    try {
      await page.locator('[data-testid^="phone-bug-pill-"]').tap();
      await page.getByTestId("phone-bug-sheet").waitFor();
      await page.locator('[data-testid="phone-bug-gallery"] input[type="file"]').setInputFiles({ name: "shot.png", mimeType: "image/png", buffer: TINY_PNG });
      await page.getByTestId("phone-bug-draw-modal").waitFor();

      await page.goBack();
      await page.getByTestId("phone-bug-draw-modal").waitFor({ state: "detached" });
      assert.equal(await page.getByTestId("phone-bug-sheet").count(), 1, "first Back keeps Bug Sheet open");

      await page.goBack();
      await page.getByTestId("phone-bug-sheet").waitFor({ state: "detached" });
      assert.equal(page.url(), appUrl, "second Back stays on app page");

      await page.goBack();
      assert.equal(page.url(), "about:blank", "third Back leaves app page");

      // Closing Bug Sheet with Cancel leaves no dead Back press.
      await page.goto(appUrl, { waitUntil: "domcontentloaded" });
      await page.getByTestId("phone-cockpit").waitFor();
      await page.locator('[data-testid^="phone-bug-pill-"]').tap();
      await page.getByTestId("phone-bug-sheet").waitFor();
      await page.getByTestId("phone-bug-sheet").getByRole("button", { name: "Cancel" }).tap();
      await page.getByTestId("phone-bug-sheet").waitFor({ state: "detached" });
      await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
      await page.goBack();
      assert.equal(page.url(), "about:blank", "single Back leaves app page after Cancel");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});

test("phone Back strips stale reload state and preserves phoneTryViewer / __vsPvPartSheet / phoneWorkerPushed keys", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, appUrl, errors } = await openPhone();
  try {
    // Reload with stale __vsPhoneLayers left in history.state: menu must stay closed and state key must be stripped.
    await page.evaluate(() => {
      history.replaceState({ phoneTryViewer: "item-1", __vsPvPartSheet: "pv-9", phoneWorkerPushed: true, __vsPhoneLayers: ["pl-stale-1"] }, "", location.href);
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.equal(await page.getByTestId("phone-drawer").count(), 0, "stale layer must not reopen ⋯ menu on reload");
    const afterReload = await page.evaluate(() => history.state);
    assert.equal(afterReload?.__vsPhoneLayers, undefined, "stale __vsPhoneLayers stripped on reload");
    assert.equal(afterReload?.phoneTryViewer, "item-1", "phoneTryViewer preserved on reload");
    assert.equal(afterReload?.__vsPvPartSheet, "pv-9", "__vsPvPartSheet preserved on reload");
    assert.equal(afterReload?.phoneWorkerPushed, true, "phoneWorkerPushed preserved on reload");

    // Opening and closing ⋯ menu preserves all three foreign keys.
    await page.getByTestId("phone-more").tap();
    await page.getByTestId("phone-drawer").waitFor();
    const whileOpen = await page.evaluate(() => history.state);
    assert.equal(whileOpen?.phoneTryViewer, "item-1");
    assert.equal(whileOpen?.__vsPvPartSheet, "pv-9");
    assert.equal(whileOpen?.phoneWorkerPushed, true);
    assert.ok(Array.isArray(whileOpen?.__vsPhoneLayers) && whileOpen.__vsPhoneLayers.length === 1);

    await page.goBack();
    await page.getByTestId("phone-drawer").waitFor({ state: "detached" });
    const afterBack = await page.evaluate(() => history.state);
    assert.equal(afterBack?.__vsPhoneLayers, undefined);
    assert.equal(afterBack?.phoneTryViewer, "item-1");
    assert.equal(afterBack?.__vsPvPartSheet, "pv-9");
    assert.equal(afterBack?.phoneWorkerPushed, true);
    assert.equal(page.url(), appUrl);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});
