// idea-2466: FirstRunModal focus management. Real-browser e2e (same harness as usage-providers.test.mjs):
// focus must move into the dialog on open, Tab/Shift+Tab must stay trapped inside it (never walk the
// sidebar behind the backdrop), and closing must restore focus to the element focused before it opened.
// Skips with the shared reason when no Chromium is available.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, ensureDist, withStepTimeout, closeBrowser, closeServer, LOCK_WAIT_MS, VITE_BUILD_MS, DEFAULT_LAUNCH_TIMEOUT_MS, findBrowser, resolvePlaywright, browserSkipReason } from "../scripts/ui-overlap/env.mjs";

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const T = { timeout: 120_000 };
const { teams: exampleTeams } = JSON.parse(readFileSync(new URL("../teams.example.json", import.meta.url), "utf8"));

// All set up: Continue is enabled, so the only dialog focusables are ✕, Check again and Continue.
const READY = {
  ready: true,
  providers: [{ id: "codex", label: "Codex", cli: "codex", status: "active", installed: true, loggedIn: true, version: "1.2.3" }],
  git: { installed: true, version: "2.47.0", installUrl: "" },
};

let pw, exe, server, baseUrl, browser, unavailable;
let launched, tearingDown = false;
const inDialog = (page) =>
  page.evaluate(() => {
    const dialog = document.querySelector(".modal-back .modal");
    return dialog?.contains(document.activeElement) ?? false;
  });
const activeText = (page) => page.evaluate(() => document.activeElement?.textContent ?? "");

/** App boot needs plausible shapes (test first-run/status is gated below; `{}` there crashes the checklist). */
const MOCK_JSON = new Map(Object.entries({
  "runner/agents": { agents: [] }, "runner/status": { enabled: true }, "profiles": { providers: [] }, "roles": { roles: {} },
  "decisions": [], "inbox": [], "providers/quota-alerts": [], "settings": {}, "health": { localAccess: "owner" }, "log": [],
}));

before(async () => {
  pw = resolvePlaywright({ npx: false });
  exe = findBrowser();
  const why = browserSkipReason({ pw, exe });
  if (why) { unavailable = why; return; }
  await withStepTimeout("ensureDist", () => ensureDist(), LOCK_WAIT_MS + VITE_BUILD_MS + 5_000);
  const dist = path.join(REPO_ROOT, "dist");
  server = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    const fp = path.join(dist, pathname === "/" ? "index.html" : pathname);
    if (!existsSync(fp) || statSync(fp).isDirectory()) { res.statusCode = 404; res.end("nf"); return; }
    res.setHeader("content-type", MIME[path.extname(fp).toLowerCase()] ?? "application/octet-stream");
    createReadStream(fp).on("error", () => { res.statusCode = 404; res.end(); }).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const launching = pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"], timeout: DEFAULT_LAUNCH_TIMEOUT_MS });
  launching.then((b) => { launched = b; if (tearingDown) void closeBrowser(b, { force: true }); }, () => {});
  browser = await withStepTimeout("chromium.launch", launching, DEFAULT_LAUNCH_TIMEOUT_MS + 5_000);
});
after(async () => {
  tearingDown = true;
  await closeBrowser(browser ?? launched, { force: !browser });
  await closeServer(server);
});

async function setupContext(registry, viewport = { width: 1920, height: 1080 }) {
  const context = await withStepTimeout("browser.newContext", () => browser.newContext({ viewport }), 15_000);
  context.setDefaultTimeout(30_000);
  await context.addInitScript(() => {
    localStorage.setItem("vs.vibeMigratedNormal", "1");
    localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.sidebarSignalsOpen", "1");
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "fun", "app.theme": "light" }));
  });
  await context.route("**/__vibesquad/**", (r) => {
    const u = r.request().url();
    for (const [k, v] of MOCK_JSON) {
      if (u.includes(`__vibesquad/${k}`)) return r.fulfill({ contentType: "application/json", body: JSON.stringify(v) });
    }
    return r.fulfill({ contentType: "application/json", body: "{}" });
  });
  await context.route("**/api/teams", route => route.fulfill({ json: registry }));
  await context.route("**/__vibesquad/runner/events", route => route.fulfill({
    contentType: "text/event-stream",
    body: 'data: {"kind":"roster","agents":[]}\n\n',
  }));
  return context;
}

test("idea-2466: the bundled registry opens FirstRunModal, traps focus and restores the opener", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const context = await setupContext({ teams: exampleTeams, example: true });
  // Gate first-run/status: the app opens the Setup Checklist when it lands, so we get a real opener
  // (a focused sidebar control) to check the restore-against against.
  let release;
  const gate = new Promise((r) => (release = r));
  await context.route("**/__vibesquad/first-run/status", async (route) => {
    await gate;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(READY) });
  });
  const page = await withStepTimeout("context.newPage", () => context.newPage(), 15_000);
  try {
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    const opener = page.getByTestId("sidebar-settings-btn");
    await opener.waitFor();
    await opener.focus();
    release();

    const modal = page.getByTestId("first-run-checklist-modal");
    await modal.waitFor({ timeout: 5_000 });

    await t.test("focus moves into the dialog on open", async () => {
      assert.equal(await inDialog(page), true, "activeElement is inside the dialog");
      // No autoFocus child here: focus lands on the dialog container (tabIndex={-1}), not on ✕,
      // so an accidental Enter cannot immediately close the checklist.
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "first-run-checklist-modal");
    });

    await t.test("Tab walks the dialog's focusables and wraps at the ends", async () => {
      // Focus starts on the dialog container; the next Tab target is the footer, DOM order.
      await page.keyboard.press("Tab");
      assert.match(await activeText(page), /Check again/);
      await page.keyboard.press("Tab");
      assert.match(await activeText(page), /Continue/);
      await page.keyboard.press("Tab"); // at the last: wraps to the first (✕)
      assert.match(await activeText(page), /✕/);
      await page.keyboard.press("Shift+Tab"); // at the first: wraps to the last
      assert.match(await activeText(page), /Continue/);
    });

    await t.test("Tab cannot walk the sidebar behind the backdrop", async () => {
      await page.evaluate(() => document.querySelector('[data-testid="sidebar-settings-btn"]').focus());
      assert.equal(await inDialog(page), false);
      await page.keyboard.press("Tab");
      assert.equal(await inDialog(page), true, "focus pulled back into the dialog");
      await page.evaluate(() => document.querySelector('[data-testid="sidebar-settings-btn"]').focus()); // behind the backdrop again
      await page.keyboard.press("Shift+Tab");
      assert.equal(await inDialog(page), true, "Shift+Tab pulled back into the dialog too");
    });

    await t.test("closing restores focus to the opener", async () => {
      await page.keyboard.press("Escape");
      await modal.waitFor({ state: "detached" });
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "sidebar-settings-btn");
      assert.equal(await page.evaluate(() => localStorage.getItem("vs.firstRunDone")), "1");
    });
  } finally {
    await withStepTimeout("context.close", () => context.close(), 5_000).catch(() => {});
  }
});

for (const [label, marker] of [["absent", {}], ["false", { example: false }]]) {
  test(`a configured registry with example ${label} leaves the Setup Checklist closed`, T, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const context = await setupContext({ teams: exampleTeams, ...marker });
    let statusRequests = 0;
    await context.route("**/__vibesquad/first-run/status", (route) => {
      statusRequests++;
      return route.fulfill({ json: READY });
    });
    try {
      const page = await context.newPage();
      await page.goto(baseUrl, { waitUntil: "networkidle" });
      assert.equal(statusRequests, 0);
      assert.equal(await page.getByTestId("first-run-checklist-modal").count(), 0);
    } finally {
      await context.close();
    }
  });
}

test("the Setup Checklist fits a 320px cold focus load with safe-area insets", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const context = await setupContext({ teams: exampleTeams, example: true }, { width: 320, height: 700 });
  await context.route("**/__vibesquad/first-run/status", (route) => route.fulfill({ json: READY }));
  try {
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    const insets = { top: 24, bottom: 20 };
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets });
    await page.goto(`${baseUrl}/?focus=1`, { waitUntil: "domcontentloaded" });
    const modal = page.getByTestId("first-run-checklist-modal");
    await modal.waitFor({ timeout: 5_000 });
    const bounds = await page.locator(".modal-back .modal").boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 320, "checklist fits the viewport");
    assert.ok(bounds.y >= insets.top && bounds.y + bounds.height <= 700 - insets.bottom, "checklist clears the top and bottom insets");
    await page.getByTestId("first-run-continue-btn").click();
    await modal.waitFor({ state: "detached" });
  } finally {
    await context.close();
  }
});

test("a pending health response cannot auto-open the Setup Checklist for a read-only tab", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const context = await setupContext({ teams: exampleTeams, example: true });
  let releaseHealth;
  const healthGate = new Promise((resolve) => (releaseHealth = resolve));
  await context.route("**/__vibesquad/health", async (route) => {
    await healthGate;
    await route.fulfill({ json: { localAccess: "read-only" } });
  });
  let statusRequests = 0;
  await context.route("**/__vibesquad/first-run/status", (route) => {
    statusRequests++;
    return route.fulfill({ json: READY });
  });
  let archivedRequests = 0;
  await context.route("**/__vibesquad/runner/agents**", (route) => {
    if (route.request().url().includes("archived=1")) archivedRequests++;
    return route.fulfill({ json: { agents: [], total: 0, hasMore: false, nextOffset: null } });
  });
  try {
    const page = await context.newPage();
    const startup = Promise.all([
      page.waitForRequest("**/__vibesquad/health"),
      page.waitForResponse("**/api/teams"),
      page.waitForResponse("**/__vibesquad/runner/events"),
    ]);
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await startup;
    await assert.rejects(page.waitForRequest("**/__vibesquad/first-run/status", { timeout: 500 }), { name: "TimeoutError" });
    releaseHealth();
    await page.waitForLoadState("networkidle");
    assert.equal(statusRequests, 0);
    assert.equal(archivedRequests, 0, "read-only tab makes no archived request at startup");
    assert.equal(await page.getByTestId("first-run-checklist-modal").count(), 0);
  } finally {
    releaseHealth();
    await context.close();
  }
});
