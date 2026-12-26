// Phone Back-button contract (idea-3747) at 360x640.
// Proves every phone overlay closes one layer per Back, leaves no dead Back after tap/Escape/outside-tap/item-choice,
// avoids races when a menu item opens another screen, cleans stale reload state, and preserves p2/p3/worker history keys.
import "./setup/hermetic.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, ensureDist, findBrowser, resolvePlaywright, browserSkipReason, withStepTimeout, closeBrowser, closeServer } from "../scripts/ui-overlap/env.mjs";

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const SHOTS_DIR = process.env.VS_TEST_PHONE_BACK_SHOTS || "";
const ANDROID_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36";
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

async function openPhone(urlQuery = "?demo=&riff=1&team=vibesquad", opts = {}) {
  const { userAgent, initScript = "", setupRoutes, viewport = { width: 360, height: 640 } } = opts;
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 2,
    colorScheme: "dark",
    hasTouch: true,
    isMobile: true,
    ...(userAgent ? { userAgent } : {}),
  });
  await context.addInitScript(`try{
    localStorage.setItem("vs.skin", "final-mock");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.vibePicked", "1");
    const p = JSON.parse(localStorage.getItem("vs.prefs.v1") || "{}");
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ ...p, "app.theme": "dark", "app.vibe": "boring" }));
  }catch{}${initScript}`);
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
  if (setupRoutes) await setupRoutes(page);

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

  // 5. Provider switch dialog (opened via ComposerMore -> Switch provider on idle Overlord): Back closes it and second Back leaves page.
  {
    const idleOverlord = {
      id: "rn-overlord-modal-1",
      title: "Overlord",
      status: "idle",
      cwd: "/workspace/vibesquad/worktrees/hub",
      provider: "claude",
      model: "claude-sonnet-5-5",
      labels: { team: "vibesquad", lane: "riffbot", role: "lead" },
    };
    const { context, page, appUrl, errors } = await openPhone("?team=vibesquad", {
      initScript: `
        try { localStorage.setItem("vs.firstRunDone", "1"); } catch {}
        class FixtureEventSource {
          constructor() {
            setTimeout(() => {
              this.onopen && this.onopen();
              this.onmessage && this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify([idleOverlord])} }) });
            }, 0);
          }
          close() {}
        }
        window.EventSource = FixtureEventSource;
      `,
      setupRoutes: async (p) => {
        await p.route("**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } }));
        await p.route("**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, lanEnabled: false } }));
        await p.route("**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } }));
        await p.route(/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: [], hasOlder: false } }));
      },
    });
    try {
      await page.locator("#shell-v2-phone-tab-chat").tap();
      await page.getByTestId("composer-more-btn").tap();
      await page.getByTestId("composer-more-menu").waitFor();
      await page.getByTestId("drawer-switch-provider-btn").tap();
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
      const surfaceBefore = await page.getByTestId("phone-cockpit").getAttribute("data-surface");
      const activeTabBefore = await page.locator('.shell-v2-phone-tabs [role="tab"][aria-selected="true"]').getAttribute("id");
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
        assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), surfaceBefore, "stays on prior surface after Back closes modal");
        assert.equal(await page.locator('.shell-v2-phone-tabs [role="tab"][aria-selected="true"]').getAttribute("id"), activeTabBefore, "stays on prior tab after Back closes modal");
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

test("phone Back handles waiver confirmation, secret input, ref popover, and team actions modal (Back + own close)", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);

  // 1. Waiver confirmation (PhoneActionConfirmation inside Needs you -> OwnerActionCard).
  {
    const H3 = "c".repeat(64);
    const waiverItem = {
      id: "ny-00000000000000000903",
      kind: "action",
      source: "log",
      ask: "Tier A review needs a waiver",
      squad: "vibesquad",
      lane: "vibesquad",
      ts: Date.now(),
      structured: true,
      action: { verb: "review-waiver", args: { team: "vibesquad", lane: "vibesquad", branch: "unit-and-phone-back", reason: "Reviewer family capped" } },
    };
    const { context, page, appUrl, errors } = await openPhone("?team=vibesquad", {
      setupRoutes: async (p) => {
        await p.route("**/__vibesquad/decisions", (r) => r.fulfill({ json: { ok: true, items: [waiverItem], count: 1, agentsOk: true, generatedAt: new Date().toISOString() } }));
        await p.route("**/__vibesquad/runner/review-waiver", (r) => r.fulfill({ json: { grants: [] } }));
        await p.route("**/__vibesquad/owner-actions/preview?*", (r) => r.fulfill({
          json: { preview: { cardId: waiverItem.id, verb: "review-waiver", previewHash: H3, targets: [waiverItem.action.args], reviewerGate: "Tier A reviewer independence", expiresAfterMs: 3600000, existingGrants: [] } },
        }));
      },
    });
    try {
      await page.getByRole("tablist", { name: "Cockpit", exact: true }).getByRole("tab", { name: /^Needs you/ }).tap();
      const moreQ = page.getByTestId("decide-mock-q-more");
      if (await moreQ.count() > 0 && await moreQ.isVisible()) await moreQ.tap();
      const qBtn = page.getByTestId(`decide-mock-q-${waiverItem.id}`);
      if (await qBtn.count() > 0) {
        await qBtn.scrollIntoViewIfNeeded();
        await qBtn.tap();
      }
      const card = page.getByTestId(`boring-decision-card-${waiverItem.id}`);
      await card.getByRole("button", { name: /Review waiver|See the details/i }).scrollIntoViewIfNeeded();
      await card.getByRole("button", { name: /Review waiver|See the details/i }).tap();
      const approveBtn = card.getByRole("button", { name: /^(Approve|Allow this skip)$/i });
      await approveBtn.scrollIntoViewIfNeeded();
      await approveBtn.tap();
      const diff = card.getByRole("region", { name: "Review waiver grant" });
      await diff.waitFor();
      const needsUrl = page.url();

      await page.goBack();
      await diff.waitFor({ state: "detached" });
      assert.equal(await approveBtn.isVisible(), true, "Back cancels waiver confirmation and returns to preview");
      assert.equal(page.url(), needsUrl, "Back stays on Needs you page after closing waiver confirmation");

      await approveBtn.tap();
      await diff.waitFor();
      await diff.getByRole("button", { name: "Cancel" }).tap();
      await diff.waitFor({ state: "detached" });
      await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
      await page.goBack();
      assert.notEqual(page.url(), needsUrl, "no dead Back after Cancel on waiver confirmation");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }

  // 2. Secret input popover (opened from ComposerMore; never stores secret in history.state or storage).
  {
    const { context, page, appUrl, errors } = await openPhone();
    try {
      // Fake secret fixture (0.5 B1 gitleaks gate).
      const secretVal = "vs-test-secret-never-persist-987654"; // gitleaks:allow
      await page.locator("#shell-v2-phone-tab-chat").tap();
      await page.getByTestId("composer-more-btn").tap();
      await page.getByTestId("composer-more-menu").waitFor();
      await page.getByTestId("composer-secret-btn").tap();
      const pop = page.getByTestId("secret-input-popover");
      await pop.waitFor();
      await pop.getByTestId("secret-value-input").fill(secretVal);
      const leakCheck = await page.evaluate((s) => {
        return {
          inHistory: JSON.stringify(history.state ?? {}).includes(s),
          inLocal: Object.values(localStorage).some((v) => String(v).includes(s)),
          inSession: Object.values(sessionStorage).some((v) => String(v).includes(s)),
        };
      }, secretVal);
      assert.deepEqual(leakCheck, { inHistory: false, inLocal: false, inSession: false }, "secret never written to history/storage");

      await page.goBack();
      await pop.waitFor({ state: "detached" });
      assert.equal(page.url(), appUrl, "Back closes secret input and stays on page");

      await page.getByTestId("composer-more-btn").tap();
      await page.getByTestId("composer-more-menu").waitFor();
      await page.getByTestId("composer-secret-btn").tap();
      await pop.waitFor();
      assert.equal(await pop.getByTestId("secret-value-input").inputValue(), "", "reopening secret input after Back starts empty");
      await pop.getByTestId("secret-cancel-btn").tap();
      await pop.waitFor({ state: "detached" });
      await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
      await page.goBack();
      assert.equal(page.url(), "about:blank", "no dead Back after closing secret input with ✕");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }

  // 3. Ref popover (context ref link in demo chat timeline).
  {
    const { context, page, appUrl, errors } = await openPhone();
    try {
      await page.locator("#shell-v2-phone-tab-chat").tap();
      const refLink = page.getByTestId("tl-ref-link").first();
      await refLink.scrollIntoViewIfNeeded();
      await refLink.tap();
      const pop = page.locator('.ref-popover[role="dialog"]');
      await pop.waitFor();

      await page.goBack();
      await pop.waitFor({ state: "detached" });
      assert.equal(page.url(), appUrl, "Back closes ref popover and stays on page");

      await refLink.tap();
      await pop.waitFor();
      await refLink.tap();
      await pop.waitFor({ state: "detached" });
      await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
      await page.goBack();
      assert.equal(page.url(), "about:blank", "no dead Back after toggling ref popover closed");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }

  // 4. TeamActions Modal own close control (provider picker ✕ via ComposerMore on idle Overlord).
  {
    const idleOverlord = {
      id: "rn-overlord-modal-2",
      title: "Overlord",
      status: "idle",
      cwd: "/workspace/vibesquad/worktrees/hub",
      provider: "claude",
      model: "claude-sonnet-5-5",
      labels: { team: "vibesquad", lane: "riffbot", role: "lead" },
    };
    const { context, page, errors } = await openPhone("?team=vibesquad", {
      initScript: `
        try { localStorage.setItem("vs.firstRunDone", "1"); } catch {}
        class FixtureEventSource {
          constructor() {
            setTimeout(() => {
              this.onopen && this.onopen();
              this.onmessage && this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify([idleOverlord])} }) });
            }, 0);
          }
          close() {}
        }
        window.EventSource = FixtureEventSource;
      `,
      setupRoutes: async (p) => {
        await p.route("**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } }));
        await p.route("**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, lanEnabled: false } }));
        await p.route("**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } }));
        await p.route(/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: [], hasOlder: false } }));
      },
    });
    try {
      await page.locator("#shell-v2-phone-tab-chat").tap();
      await page.getByTestId("composer-more-btn").tap();
      await page.getByTestId("composer-more-menu").waitFor();
      await page.getByTestId("drawer-switch-provider-btn").tap();
      const dlg = page.locator('.modal-back [role="dialog"]');
      await dlg.waitFor();
      await dlg.getByRole("button", { name: "✕" }).tap();
      await dlg.waitFor({ state: "detached" });
      await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
      await page.goBack();
      assert.equal(page.url(), "about:blank", "no dead Back after closing TeamActions Modal with ✕");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});

test("phone Back handles allow rules, apply to promise, and chat file actions via mocked runner", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const CWD = "/workspace/vibesquad/worktrees/hub";
  const agent = {
    id: "rn-phone-riff",
    title: "RiffBot",
    status: "idle",
    cwd: CWD,
    provider: "claude",
    labels: { team: "vibesquad", lane: "riffbot", role: "brainstorm" },
    requiresAttention: true,
    pendingPermissions: [{
      id: "perm-1",
      toolName: "Bash",
      description: "Run git status",
      input: { command: "git status" },
    }],
  };
  const timelineEntries = [
    { timestamp: "2026-12-25T15:00:00.000Z", seqStart: 0, seqEnd: 0, item: { type: "user_message", text: "Check docs/example.md" } },
    { timestamp: "2026-12-25T15:00:05.000Z", seqStart: 1, seqEnd: 1, item: { type: "assistant_message", text: "Docs: `docs/example.md` is ready for review." } },
  ];
  const makeRunnerInit = (withPerm = false) => `
    try { localStorage.setItem("vs.firstRunDone", "1"); } catch {}
    class FixtureEventSource {
      constructor() {
        window.emitRunner = event => this.onmessage({ data: JSON.stringify(event) });
        setTimeout(() => {
          this.onopen && this.onopen();
          window.emitRunner({ kind: "roster", agents: ${JSON.stringify([{ ...agent, pendingPermissions: withPerm ? agent.pendingPermissions : [], requiresAttention: withPerm }])} });
        }, 0);
      }
      close() {}
    }
    window.EventSource = FixtureEventSource;
  `;
  const runnerRoutes = async (p) => {
    await p.route("**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } }));
    await p.route("**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, lanEnabled: false } }));
    await p.route("**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } }));
    await p.route(/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: timelineEntries, hasOlder: false } }));
    await p.route("**/__vibesquad/fs/resolve?*", (r) => {
      const name = new URL(r.request().url()).searchParams.get("name");
      return r.fulfill({ json: { ok: true, cwd: CWD, path: name === "docs/example.md" ? "docs/example.md" : null } });
    });
    await p.route("**/__vibesquad/fs/read?*", (r) => r.fulfill({
      status: 200,
      body: "# Example\n\nPhone test file.\n",
      headers: { "content-type": "text/markdown", "x-vs-size": "29", "x-vs-modified": new Date().toISOString() },
    }));
    await p.route("**/__vibesquad/conference/rooms*", (r) => r.fulfill({
      json: { ok: true, rooms: [{ id: "room-1", title: "Phone room", squad: "vibesquad", lineup: [], finalizer: 0, slate: "", slateFlagged: false, archived: false, docs: [], roundCount: 1, status: "done" }] },
    }));
    await p.route("**/__vibesquad/conference/rooms/room-1", (r) => r.fulfill({
      json: { ok: true, room: { id: "room-1", title: "Phone room", squad: "vibesquad", lineup: [], finalizer: 0, slate: "", slateFlagged: false, archived: false, docs: [], roundCount: 1, status: "done", rounds: [] } },
    }));
    await p.route("**/__vibesquad/proposals*", (r) => r.fulfill({ json: { ok: true, proposals: [], items: [] } }));
    await p.route("**/__vibesquad/claude/settings*", (r) => r.fulfill({ json: { ok: true, files: [] } }));
  };
  const openRiffBot = async (page) => {
    await page.getByTestId("phone-more").tap();
    await page.getByTestId("phone-open-riffbot-btn").scrollIntoViewIfNeeded();
    await page.getByTestId("phone-open-riffbot-btn").tap();
    await page.getByTestId("phone-drawer").waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
  };

  // 1. Allow rules modal (opened from PermissionCard -> ⋯ -> Allow rules…).
  {
    const { context, page, errors } = await openPhone("?team=vibesquad", { initScript: makeRunnerInit(true), setupRoutes: runnerRoutes });
    try {
      await openRiffBot(page);
      const riffUrl = page.url();
      await page.getByTestId("perm-question-more-btn").waitFor();
      await page.getByTestId("perm-question-more-btn").tap();
      await page.getByTestId("perm-allow-rules-menu-item").tap();
      const modal = page.getByTestId("allow-rules-modal");
      await modal.waitFor();

      await page.goBack();
      await modal.waitFor({ state: "detached" });
      assert.equal(page.url(), riffUrl, "Back closes AllowRulesModal and stays on page");

      await page.getByTestId("perm-question-more-btn").tap();
      await page.getByTestId("perm-allow-rules-menu-item").tap();
      await modal.waitFor();
      await modal.getByRole("button", { name: "Close", exact: true }).tap();
      await modal.waitFor({ state: "detached" });
      await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
      await page.goBack();
      assert.equal(page.url(), "about:blank", "no dead Back after closing AllowRulesModal with Close");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }

  // 2. Apply to Promise sheet (opened from assistant message header ⋯ bottom sheet).
  {
    const { context, page, errors } = await openPhone("?team=vibesquad", { initScript: makeRunnerInit(false), setupRoutes: runnerRoutes });
    try {
      await openRiffBot(page);
      const riffUrl = page.url();
      const assistantMsg = page.locator(".tl-assistant").first();
      await assistantMsg.waitFor();
      await assistantMsg.getByTestId("tl-msg-menu-btn").tap();
      const msgSheet = page.getByTestId("tl-msg-menu-sheet");
      await msgSheet.waitFor();
      await msgSheet.getByRole("button", { name: "Apply to Promise" }).tap();
      const sheet = page.locator("dialog.promise-sheet");
      await sheet.waitFor();

      await page.goBack();
      await sheet.waitFor({ state: "detached" });
      assert.equal(page.url(), riffUrl, "Back closes ApplyToPromiseSheet and stays on page");

      await assistantMsg.getByTestId("tl-msg-menu-btn").tap();
      await msgSheet.waitFor();
      await msgSheet.getByRole("button", { name: "Apply to Promise" }).tap();
      await sheet.waitFor();
      await sheet.getByRole("button", { name: "Cancel" }).tap();
      await sheet.waitFor({ state: "detached" });
      await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
      await page.goBack();
      assert.equal(page.url(), "about:blank", "no dead Back after closing ApplyToPromiseSheet with Cancel");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }

  // 3. Chat file actions dialog (opened via contextmenu on assistant file link -> Attach to Conference room…).
  {
    const { context, page, errors } = await openPhone("?team=vibesquad", { initScript: makeRunnerInit(false), setupRoutes: runnerRoutes });
    try {
      await openRiffBot(page);
      const riffUrl = page.url();
      const docLink = page.locator(".tl-assistant .tl-file-link", { hasText: "docs/example.md" }).first();
      await docLink.waitFor();
      await docLink.scrollIntoViewIfNeeded();
      const box = await docLink.boundingBox();
      await docLink.dispatchEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 });
      const menu = page.getByTestId("custom-context-menu");
      await menu.waitFor();
      await menu.getByRole("menuitem", { name: /^Attach to Conference room/ }).click();
      const dialog = page.getByTestId("chat-file-attach-dialog");
      await dialog.waitFor();

      await page.goBack();
      await dialog.waitFor({ state: "detached" });
      assert.equal(page.url(), riffUrl, "Back closes ChatFileActions dialog and stays on page");

      await docLink.scrollIntoViewIfNeeded();
      const box2 = await docLink.boundingBox();
      await docLink.dispatchEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box2.x + box2.width / 2, clientY: box2.y + box2.height / 2 });
      await menu.waitFor();
      await menu.getByRole("menuitem", { name: /^Attach to Conference room/ }).click();
      await dialog.waitFor();
      await dialog.getByRole("button", { name: "Cancel" }).tap();
      await dialog.waitFor({ state: "detached" });
      await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
      await page.goBack();
      assert.equal(page.url(), "about:blank", "no dead Back after closing ChatFileActions dialog with Cancel");
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});

test("phone Back handles rapid open/close and Forward after Back without trapping", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, appUrl, errors } = await openPhone();
  try {
    // Rapid open/close cycles on ⋯ menu.
    for (let i = 0; i < 4; i++) {
      await page.getByTestId("phone-more").tap();
      await page.getByTestId("phone-drawer").waitFor();
      await page.getByTestId("phone-more").tap();
      await page.getByTestId("phone-drawer").waitFor({ state: "detached" });
    }
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);

    // Rapid open/close cycles on ComposerMore -> Secret Input popover.
    await page.locator("#shell-v2-phone-tab-chat").tap();
    for (let i = 0; i < 4; i++) {
      await page.getByTestId("composer-more-btn").tap();
      await page.getByTestId("composer-more-menu").waitFor();
      await page.getByTestId("composer-secret-btn").tap();
      await page.getByTestId("secret-input-popover").waitFor();
      await page.getByTestId("secret-cancel-btn").tap();
      await page.getByTestId("secret-input-popover").waitFor({ state: "detached" });
    }
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);

    // Open ⋯ menu -> Back closes it -> Forward must not trap or reopen a broken overlay.
    await page.getByTestId("phone-more").tap();
    await page.getByTestId("phone-drawer").waitFor();
    await page.goBack();
    await page.getByTestId("phone-drawer").waitFor({ state: "detached" });
    assert.equal(page.url(), appUrl);

    await page.goForward();
    await page.waitForTimeout(100);
    assert.equal(page.url(), appUrl, "Forward stays on app page");
    assert.equal(await page.getByTestId("phone-drawer").count(), 0, "Forward after Back does not reopen closed overlay");
    assert.equal(await page.getByTestId("phone-cockpit").isVisible(), true, "cockpit remains healthy after Forward");

    // Reopening after Forward + Back works normally.
    await page.getByTestId("phone-more").tap();
    await page.getByTestId("phone-drawer").waitFor();
    await page.goBack();
    await page.getByTestId("phone-drawer").waitFor({ state: "detached" });
    assert.equal(page.url(), appUrl);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("phone top bar does not double-pay status-bar inset when limits strip is visible (0px and 28px)", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const quotaPayload = () => ({
    quotaAlerts: [{
      provider: "claude",
      window: "5h",
      usedPct: 100,
      resetsAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
    }],
    tripwireAlerts: [],
  });

  const cases = [
    { name: "0px-no-strip", android: false, strip: false, expectPadTop: 4 },
    { name: "0px-with-strip", android: false, strip: true, expectPadTop: 4 },
    { name: "28px-no-strip", android: true, strip: false, expectPadTop: 32 },
    { name: "28px-with-strip", android: true, strip: true, expectPadTop: 4 },
  ];

  for (const c of cases) {
    const { context, page, errors } = await openPhone("?demo=&riff=1&team=vibesquad", {
      userAgent: c.android ? ANDROID_UA : undefined,
      setupRoutes: async (p) => {
        await p.route("**/__vibesquad/providers/quota-alerts", (r) => r.fulfill({ json: c.strip ? quotaPayload() : { quotaAlerts: [], tripwireAlerts: [] } }));
      },
    });
    try {
      if (c.strip) await page.getByTestId("phone-quota-strip").waitFor();
      else assert.equal(await page.getByTestId("phone-quota-strip").count(), 0);
      const m = await page.evaluate(() => {
        const strip = document.querySelector('[data-testid="phone-quota-strip"]');
        const bar = document.querySelector(".phone-bar");
        const btn = bar?.querySelector("button");
        const stripRect = strip?.getBoundingClientRect();
        const barRect = bar?.getBoundingClientRect();
        const btnRect = btn?.getBoundingClientRect();
        return {
          padTop: parseFloat(getComputedStyle(bar).paddingTop),
          stripPadTop: strip ? parseFloat(getComputedStyle(strip).paddingTop) : 0,
          stripBottom: stripRect ? stripRect.bottom : 0,
          barTop: barRect ? barRect.top : 0,
          btnTop: btnRect ? btnRect.top : 0,
        };
      });
      assert.equal(m.padTop, c.expectPadTop, `${c.name}: expected .phone-bar paddingTop=${c.expectPadTop}, got ${m.padTop}`);
      if (c.strip && c.android) {
        assert.equal(m.stripPadTop, 28, "strip pays 28px Android inset once");
        assert.ok(m.btnTop >= 75 && m.btnTop <= 80, `${c.name}: expected buttons near y=77, got y=${m.btnTop}`);
      } else if (!c.strip && c.android) {
        assert.ok(m.btnTop >= 30 && m.btnTop <= 36, `${c.name}: expected buttons near y=32, got y=${m.btnTop}`);
      }
      if (SHOTS_DIR && c.strip && c.android) {
        mkdirSync(SHOTS_DIR, { recursive: true });
        await page.screenshot({ path: path.join(SHOTS_DIR, "top-bar-strip-28px.png") });
      }
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});

test("phone Back handles new phone chat layers in Overlord and worker chats (ComposerMore, Tools, ContextMenuHost, stacking, draft & photo survive)", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const CWD = "/workspace/vibesquad/worktrees/hub";
  const overlordAgent = {
    id: "rn-overlord-back",
    title: "Overlord",
    status: "idle",
    cwd: CWD,
    provider: "claude",
    model: "claude-sonnet-5-5",
    labels: { team: "vibesquad", lane: "riffbot", role: "lead" },
  };
  const workerAgent = {
    id: "rn-worker-back",
    title: "Worker · Back check",
    status: "idle",
    cwd: CWD,
    provider: "claude",
    model: "claude-sonnet-5-5",
    labels: { team: "vibesquad", lane: "vibesquad", role: "worker" },
  };
  const timelineEntries = [
    { timestamp: "2026-12-25T15:00:00.000Z", seqStart: 0, seqEnd: 0, item: { type: "user_message", text: "Hello from phone" } },
    { timestamp: "2026-12-25T15:00:05.000Z", seqStart: 1, seqEnd: 1, item: { type: "assistant_message", text: "Reply ready for file menu on `docs/example.md`." } },
  ];
  const initScript = `
    try { localStorage.setItem("vs.firstRunDone", "1"); } catch {}
    class FixtureEventSource {
      constructor() {
        window.emitRunner = event => this.onmessage({ data: JSON.stringify(event) });
        setTimeout(() => {
          this.onopen && this.onopen();
          window.emitRunner({ kind: "roster", agents: ${JSON.stringify([overlordAgent, workerAgent])} });
        }, 0);
      }
      close() {}
    }
    window.EventSource = FixtureEventSource;
  `;
  const setupRoutes = async (p) => {
    await p.route("**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } }));
    await p.route("**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, lanEnabled: false } }));
    await p.route("**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } }));
    await p.route(/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: timelineEntries, hasOlder: false } }));
    await p.route("**/__vibesquad/fs/resolve?*", (r) => {
      const name = new URL(r.request().url()).searchParams.get("name");
      return r.fulfill({ json: { ok: true, cwd: CWD, path: name === "docs/example.md" ? "docs/example.md" : null } });
    });
    await p.route("**/__vibesquad/fs/read?*", (r) => r.fulfill({
      status: 200,
      body: "# Example\n\nPhone test file.\n",
      headers: { "content-type": "text/markdown", "x-vs-size": "29", "x-vs-modified": new Date().toISOString() },
    }));
    await p.route("**/__vibesquad/log*", (r) => r.fulfill({ json: [] }));
  };
  const seedDraftAndPhoto = async (page, text) => {
    const ta = page.locator(".phone-mock-chat .composer textarea");
    await ta.waitFor();
    await ta.fill(text);
    await page.locator('.phone-mock-chat .composer input[type="file"]').setInputFiles({
      name: "keep-me.png",
      mimeType: "image/png",
      buffer: TINY_PNG,
    });
    await page.locator(".phone-mock-chat .composer-thumb").waitFor();
  };
  const assertDraftAndPhoto = async (page, text, label) => {
    assert.equal(await page.locator(".phone-mock-chat .composer textarea").inputValue(), text, `${label}: draft survived`);
    assert.equal(await page.locator(".phone-mock-chat .composer-thumb").count(), 1, `${label}: photo survived`);
  };
  const openCtxOnReply = async (page) => {
    // Plain message text leaves contextmenu unhandled on phone so native press-and-hold selection works;
    // file links inside replies still open ContextMenuHost.
    const docLink = page.locator(".phone-mock-chat .tl-assistant .tl-file-link", { hasText: "docs/example.md" }).first();
    await docLink.waitFor();
    await docLink.scrollIntoViewIfNeeded();
    const box = await docLink.boundingBox();
    await docLink.dispatchEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 });
    const menu = page.getByTestId("custom-context-menu");
    await menu.waitFor();
    return menu;
  };

  for (const chat of [
    { name: "Overlord", query: "?team=vibesquad", draft: "Keep this Overlord draft" },
    { name: "Worker", query: `?team=vibesquad&agent=${workerAgent.id}`, draft: "Keep this Worker draft" },
  ]) {
    const { context, page, appUrl, errors } = await openPhone(chat.query, { initScript, setupRoutes });
    try {
      if (chat.name === "Overlord") await page.locator("#shell-v2-phone-tab-chat").tap();
      await page.locator(".phone-mock-chat .tl-assistant").first().waitFor();
      await seedDraftAndPhoto(page, chat.draft);

      // 1. ComposerMore (model/provider/thinking/menu): Back closes only it; own close leaves no dead Back.
      const moreBtn = page.getByTestId("composer-more-btn");
      const moreMenu = page.getByTestId("composer-more-menu");
      await moreBtn.tap();
      await moreMenu.waitFor();
      assert.equal(await moreMenu.getByTestId("drawer-provider-select").evaluate((el) => el.tagName), "SELECT", `${chat.name}: provider picker is native select`);
      assert.equal(await moreMenu.getByTestId("drawer-model-select").evaluate((el) => el.tagName), "SELECT", `${chat.name}: model picker is native select`);
      assert.equal(await moreMenu.getByTestId("drawer-thinking-select").count() > 0 ? await moreMenu.getByTestId("drawer-thinking-select").evaluate((el) => el.tagName) : "SELECT", "SELECT", `${chat.name}: thinking picker is native select if present`);
      await page.goBack();
      await moreMenu.waitFor({ state: "detached" });
      assert.equal(page.url(), appUrl, `${chat.name}: Back closes ComposerMore and stays on page`);
      await assertDraftAndPhoto(page, chat.draft, `${chat.name} ComposerMore Back`);

      // Custom model input inside ComposerMore: Back closes ComposerMore, draft & photo survive.
      await moreBtn.tap();
      await moreMenu.waitFor();
      await moreMenu.getByTestId("drawer-model-select").selectOption("__custom__");
      await moreMenu.getByTestId("drawer-model-input").waitFor();
      await page.goBack();
      await moreMenu.waitFor({ state: "detached" });
      assert.equal(page.url(), appUrl, `${chat.name}: Back closes ComposerMore from custom model input`);
      await assertDraftAndPhoto(page, chat.draft, `${chat.name} custom model Back`);

      // Own toggle close leaves no dead Back.
      await moreBtn.tap();
      await moreMenu.waitFor();
      await moreBtn.tap();
      await moreMenu.waitFor({ state: "detached" });
      await page.waitForFunction(() => !history.state?.__vsPhoneLayers);

      // 2. Tools panel: Back closes only it; own ✕ button leaves no dead Back.
      const toolsBtn = page.getByTestId("one-chat-tools-btn");
      const toolsPanel = page.getByTestId("chat-tools-panel");
      await toolsBtn.tap();
      await toolsPanel.waitFor();
      await page.goBack();
      await toolsPanel.waitFor({ state: "detached" });
      assert.equal(page.url(), appUrl, `${chat.name}: Back closes Tools and stays on page`);
      await assertDraftAndPhoto(page, chat.draft, `${chat.name} Tools Back`);

      await toolsBtn.tap();
      await toolsPanel.waitFor();
      await page.getByTestId("chat-tools-close").tap();
      await toolsPanel.waitFor({ state: "detached" });
      await page.waitForFunction(() => !history.state?.__vsPhoneLayers);

      // 3. Long-press / ContextMenuHost: Back closes only it; tap outside leaves no dead Back.
      const ctxMenu = await openCtxOnReply(page);
      await page.goBack();
      await ctxMenu.waitFor({ state: "detached" });
      assert.equal(page.url(), appUrl, `${chat.name}: Back closes context menu and stays on page`);
      await assertDraftAndPhoto(page, chat.draft, `${chat.name} ContextMenu Back`);

      const ctxMenu2 = await openCtxOnReply(page);
      const ctxBox = await ctxMenu2.boundingBox();
      const outX = ctxBox.x > 24 ? 10 : Math.min(350, ctxBox.x + ctxBox.width + 20);
      const outY = ctxBox.y > 24 ? 10 : Math.min(620, ctxBox.y + ctxBox.height + 20);
      await page.touchscreen.tap(outX, outY);
      await ctxMenu2.waitFor({ state: "detached" });
      await page.waitForFunction(() => !history.state?.__vsPhoneLayers);

      // 4. Stacked layers: Tools -> ComposerMore -> Back closes only ComposerMore -> Back closes Tools.
      await toolsBtn.tap();
      await toolsPanel.waitFor();
      await moreBtn.tap();
      await moreMenu.waitFor();
      await page.goBack();
      await moreMenu.waitFor({ state: "detached" });
      assert.equal(await toolsPanel.count(), 1, `${chat.name}: Back #1 keeps Tools open`);
      await page.goBack();
      await toolsPanel.waitFor({ state: "detached" });
      assert.equal(page.url(), appUrl, `${chat.name}: Back #2 closes Tools and stays on page`);

      // 5. Menu item handoff: Tools -> ComposerMore -> Secure input (closes menu, opens SecretInputPopover) -> Back #1 closes Secret -> Back #2 closes Tools.
      await toolsBtn.tap();
      await toolsPanel.waitFor();
      await moreBtn.tap();
      await moreMenu.waitFor();
      await moreMenu.getByTestId("composer-secret-btn").tap();
      await moreMenu.waitFor({ state: "detached" });
      const secretPop = page.getByTestId("secret-input-popover");
      await secretPop.waitFor();
      await page.goBack();
      await secretPop.waitFor({ state: "detached" });
      assert.equal(await toolsPanel.count(), 1, `${chat.name}: Back #1 after menu handoff keeps Tools open`);
      await page.goBack();
      await toolsPanel.waitFor({ state: "detached" });
      assert.equal(page.url(), appUrl, `${chat.name}: Back #2 closes Tools after menu handoff`);
      await assertDraftAndPhoto(page, chat.draft, `${chat.name} after stacked handoff`);

      // 6. Stacked: Tools -> ContextMenuHost -> Back #1 closes only context menu -> Back #2 closes Tools.
      await toolsBtn.tap();
      await toolsPanel.waitFor();
      const ctxMenu3 = await openCtxOnReply(page);
      await page.goBack();
      await ctxMenu3.waitFor({ state: "detached" });
      assert.equal(await toolsPanel.count(), 1, `${chat.name}: Back #1 closes context menu while keeping Tools open`);
      await page.goBack();
      await toolsPanel.waitFor({ state: "detached" });
      await page.waitForFunction(() => !history.state?.__vsPhoneLayers);

      // Final check: no dead Back left anywhere in history.
      await page.goBack();
      assert.equal(page.url(), "about:blank", `${chat.name}: no dead Back after all phone chat layers`);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});

test("phone Back handles Storybook Views menu, StorybookGuide, and sb-card popover on phone", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const sbSnapshot = {
    schemaVersion: 1,
    project: "vibesquad",
    ref: "main",
    sha: "1234567890abcdef",
    generatedAt: "2026-12-25T15:00:00.000Z",
    entities: [
      { kind: "trader", id: "ada", display: "Ada", data: {}, links: [] },
      { kind: "flag", id: "met_ada", display: "Met Ada", data: { status: "open" }, links: [] },
      {
        kind: "quest_step",
        id: "step_1",
        display: "Meet Ada at the gate",
        data: { trader: "ada", index: 1 },
        links: [
          { rel: "trader", kind: "trader", id: "ada" },
          { rel: "sets_flag", kind: "flag", id: "met_ada" },
        ],
      },
    ],
    findings: [],
    warnings: [],
  };
  const { context, page, appUrl, errors } = await openPhone("?demo=&riff=1&team=vibesquad", {
    setupRoutes: async (p) => {
      await p.route("**/api/storybook/vibesquad*", (r) => {
        const u = new URL(r.request().url());
        if (r.request().method() === "HEAD") return r.fulfill({ status: 200 });
        if (u.pathname.endsWith("/changes")) return r.fulfill({ status: 404, json: { error: "none" } });
        if (u.pathname.endsWith("/suggestions")) return r.fulfill({ status: 404, json: { error: "none" } });
        if (u.pathname.endsWith("/marks")) return r.fulfill({ json: { exists: false, marks: [] } });
        return r.fulfill({ json: sbSnapshot });
      });
    },
  });
  try {
    await page.getByTestId("phone-more").tap();
    await page.getByTestId("phone-storybook-btn").scrollIntoViewIfNeeded();
    await page.getByTestId("phone-storybook-btn").tap();
    await page.getByTestId("storybook-view").waitFor();
    const sbUrl = page.url();
    assert.ok(sbUrl.includes("sb=vibesquad"), `expected Storybook URL, got ${sbUrl}`);

    // 1. Views ▾ menu: Back closes only menu, stays in Storybook; own toggle leaves no dead Back.
    const viewsBtn = page.getByTestId("sb-mock-views-btn");
    const viewsMenu = page.getByTestId("sb-mock-views-menu");
    await viewsBtn.tap();
    await viewsMenu.waitFor();
    await page.goBack();
    await viewsMenu.waitFor({ state: "detached" });
    assert.equal(page.url(), sbUrl, "Back closes Views menu and stays in Storybook");

    await viewsBtn.tap();
    await viewsMenu.waitFor();
    await viewsBtn.tap();
    await viewsMenu.waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);

    // 2. Views ▾ -> How to use (StorybookGuide): Back closes only guide, stays in Storybook; × closes cleanly with no dead Back.
    await viewsBtn.tap();
    await viewsMenu.waitFor();
    await viewsMenu.getByRole("menuitem", { name: "How to use" }).tap();
    await viewsMenu.waitFor({ state: "detached" });
    const guide = page.getByTestId("sb-guide");
    await guide.waitFor();
    await page.goBack();
    await guide.waitFor({ state: "detached" });
    assert.equal(page.url(), sbUrl, "Back closes StorybookGuide and stays in Storybook");

    await viewsBtn.tap();
    await viewsMenu.waitFor();
    await viewsMenu.getByRole("menuitem", { name: "How to use" }).tap();
    await guide.waitFor();
    await page.getByTestId("sb-guide-close").tap();
    await guide.waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);

    // 3. Views ▾ -> Quests -> Quest web -> tap flag chip -> sb-card popover: Back closes only sb-card; Close button leaves no dead Back.
    await viewsBtn.tap();
    await viewsMenu.waitFor();
    await page.getByTestId("sb-mock-view-quests").tap();
    await viewsMenu.waitFor({ state: "detached" });
    const questUrl = page.url();
    await page.getByRole("tab", { name: "Quest web" }).tap();
    const flagChip = page.getByTestId("sb-chip-flag-met_ada").first();
    await flagChip.waitFor();
    await flagChip.tap();
    const card = page.getByTestId("sb-card");
    await card.waitFor();
    await page.goBack();
    await card.waitFor({ state: "detached" });
    assert.equal(page.url(), questUrl, "Back closes sb-card and stays on Quests tab");

    await flagChip.tap();
    await card.waitFor();
    await card.getByRole("button", { name: "Close" }).tap();
    await card.waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);

    // Exit Quests -> Story map -> app page -> about:blank with no dead Back.
    await page.goBack(); // back from Quest web to Story arcs (or Map)
    while (page.url().includes("sb=vibesquad")) {
      await page.goBack();
    }
    assert.equal(page.url(), appUrl, "Back leaves Storybook cleanly to app page");
    await page.goBack();
    await page.waitForURL("about:blank");
    assert.equal(page.url(), "about:blank", "no dead Back after Storybook overlays");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Storybook Back follow-ups: M1 Open sheet/Show me, M2 overlay close keeps scroll, L2 replaceCurrent saves scroll, L3 clean sb entry", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const longLines = Array.from({ length: 45 }, (_, i) => ({
    kind: "line",
    id: `line_${i + 1}`,
    display: `Dialogue line ${i + 1}: Ada speaks about the gate and the lantern.`,
    data: { speaker: "Ada", rowClass: "story", text: `Line ${i + 1}: keep walking past the gate until you spot the lantern.`, status: "draft" },
    links: [{ rel: "spoken_by", kind: "trader", id: "ada" }],
  }));
  const sbSnapshot = {
    schemaVersion: 1,
    project: "vibesquad",
    ref: "main",
    sha: "1234567890abcdef",
    generatedAt: "2026-12-25T15:00:00.000Z",
    entities: [
      { kind: "trader", id: "ada", display: "Ada", data: {}, links: [] },
      { kind: "trader", id: "bob", display: "Bob", data: {}, links: [] },
      { kind: "flag", id: "met_ada", display: "Met Ada", data: { status: "open" }, links: [] },
      {
        kind: "quest_step",
        id: "step_1",
        display: "Meet Ada at the gate",
        data: { trader: "ada", index: 1 },
        links: [
          { rel: "trader", kind: "trader", id: "ada" },
          { rel: "sets_flag", kind: "flag", id: "met_ada" },
        ],
      },
      {
        kind: "quest_step",
        id: "step_2",
        display: "Visit Bob at the dock",
        data: { trader: "bob", index: 1 },
        links: [{ rel: "trader", kind: "trader", id: "bob" }],
      },
      ...longLines,
    ],
    findings: [
      {
        id: "f_step_2",
        check: "#1",
        severity: "error",
        msg: "Check Bob's quest step",
        entityRef: { kind: "quest_step", id: "step_2" },
        source: null,
      },
    ],
    warnings: [],
  };
  const setupRoutes = async (p) => {
    await p.route("**/api/storybook/vibesquad*", (r) => {
      const u = new URL(r.request().url());
      if (r.request().method() === "HEAD") return r.fulfill({ status: 200 });
      if (u.pathname.endsWith("/changes")) return r.fulfill({ status: 404, json: { error: "none" } });
      if (u.pathname.endsWith("/suggestions")) return r.fulfill({ status: 404, json: { error: "none" } });
      if (u.pathname.endsWith("/marks")) return r.fulfill({ json: { exists: false, marks: [] } });
      return r.fulfill({ json: sbSnapshot });
    });
  };

  // Part A: L3 clean entry, M2 overlay pop keeps scroll, L2 replaceCurrent saves scroll, M1 Show me + Open sheet (different target).
  const { context, page, appUrl, errors } = await openPhone("?demo=&riff=1&team=vibesquad", { setupRoutes });
  try {
    // L3: stale keys on history.state must NOT leak into { sb } when replacing the menu entry.
    await page.evaluate(() => {
      history.replaceState({ phoneWorkerPushed: true, phoneTryViewer: "item-1", __vsPvPartSheet: "pv-9" }, "", location.href);
    });
    await page.getByTestId("phone-more").tap();
    await page.getByTestId("phone-storybook-btn").scrollIntoViewIfNeeded();
    await page.getByTestId("phone-storybook-btn").tap();
    await page.getByTestId("storybook-view").waitFor();
    const sbState = await page.evaluate(() => history.state);
    assert.deepEqual(sbState, { sb: "vibesquad" }, "L3: openStorybook({ replace: true }) writes a clean { sb } entry");

    const viewsBtn = page.getByTestId("sb-mock-views-btn");
    const viewsMenu = page.getByTestId("sb-mock-views-menu");

    // Navigate to Review via Views -> How to use -> Show me (different target: map -> review).
    await viewsBtn.tap();
    await viewsMenu.waitFor();
    await viewsMenu.getByRole("menuitem", { name: "How to use" }).tap();
    await page.getByTestId("sb-guide").waitFor();
    await page.getByTestId("sb-guide-go-mark").tap();
    await page.getByTestId("sb-guide").waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers && history.state?.sbNav?.tab === "review");
    const reviewUrl = page.url();

    // Review opens in Focus mode by default; switch to List so Ada's grouped rows overflow for scroll checks.
    const grpHead = page.locator(".sb-tgroup-head").first();
    await page.locator('[data-testid="sb-focus-view"], .sb-tgroup-head').first().waitFor();
    if (await page.getByTestId("sb-focus-view").isVisible()) {
      await page.getByTestId("sb-mode-list").tap();
    }
    await grpHead.waitFor();
    if ((await grpHead.getAttribute("aria-expanded")) !== "true") await grpHead.tap();
    await page.locator("[data-sb-row]").first().waitFor();
    const scrolled = await page.evaluate(async () => {
      const el = document.querySelector(".sb-mock-tabs-scroll") || document.querySelector('[data-testid="storybook-view"]');
      if (!el) return 0;
      el.scrollTop = 420;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return el.scrollTop;
    });
    assert.ok(scrolled > 100, `expected scrollable Review tab, got scrollTop=${scrolled}`);

    // M2: closing Views menu with its own button must NOT jump scroll back to 0.
    await viewsBtn.tap();
    await viewsMenu.waitFor();
    await viewsBtn.tap();
    await viewsMenu.waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
    const afterViewsToggle = await page.evaluate(async () => {
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
      return (document.querySelector(".sb-mock-tabs-scroll") || document.querySelector('[data-testid="storybook-view"]'))?.scrollTop ?? 0;
    });
    assert.ok(Math.abs(afterViewsToggle - scrolled) <= 2, `M2: Views toggle close kept scroll (${afterViewsToggle} vs ${scrolled})`);

    // M2: closing Views menu with Back must NOT jump scroll back to 0.
    await viewsBtn.tap();
    await viewsMenu.waitFor();
    await page.goBack();
    await viewsMenu.waitFor({ state: "detached" });
    const afterViewsBack = await page.evaluate(async () => {
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
      return (document.querySelector(".sb-mock-tabs-scroll") || document.querySelector('[data-testid="storybook-view"]'))?.scrollTop ?? 0;
    });
    assert.ok(Math.abs(afterViewsBack - scrolled) <= 2, `M2: Views Back kept scroll (${afterViewsBack} vs ${scrolled})`);

    // M2 + M1: open Guide while already on Review and close with ×, then open Guide and tap "Show me" (already there).
    await viewsBtn.tap();
    await viewsMenu.waitFor();
    await viewsMenu.getByRole("menuitem", { name: "How to use" }).tap();
    await page.getByTestId("sb-guide").waitFor();
    await page.getByTestId("sb-guide-close").tap();
    await page.getByTestId("sb-guide").waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
    const afterGuideClose = await page.evaluate(async () => {
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
      return (document.querySelector(".sb-mock-tabs-scroll") || document.querySelector('[data-testid="storybook-view"]'))?.scrollTop ?? 0;
    });
    assert.ok(Math.abs(afterGuideClose - scrolled) <= 2, `M2: Guide × close kept scroll (${afterGuideClose} vs ${scrolled})`);

    const depthBeforeShowMe = await page.evaluate(() => history.state?.sbNav?.depth);
    await viewsBtn.tap();
    await viewsMenu.waitFor();
    await viewsMenu.getByRole("menuitem", { name: "How to use" }).tap();
    await page.getByTestId("sb-guide").waitFor();
    await page.getByTestId("sb-guide-go-mark").tap(); // already on Review
    await page.getByTestId("sb-guide").waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
    const afterShowMeSame = await page.evaluate(async () => {
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
      return { scroll: (document.querySelector(".sb-mock-tabs-scroll") || document.querySelector('[data-testid="storybook-view"]'))?.scrollTop ?? 0, depth: history.state?.sbNav?.depth };
    });
    assert.equal(afterShowMeSame.depth, depthBeforeShowMe, "M1: Show me (already there) stays on same Review entry");
    assert.ok(Math.abs(afterShowMeSame.scroll - scrolled) <= 2, `M2: Show me (already there) kept scroll (${afterShowMeSame.scroll} vs ${scrolled})`);

    // L2: navigate from scrolled Review -> Problems via Views menu (replaceCurrent: true), then Back restores Review scroll.
    await viewsBtn.tap();
    await viewsMenu.waitFor();
    await page.getByTestId("sb-mock-view-problems").tap();
    await viewsMenu.waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers && history.state?.sbNav?.tab === "problems");

    // M1: Open card -> Open sheet → to a different sheet (Bob's quest_step) replaces card entry cleanly.
    await page.getByRole("button", { name: "Open card" }).first().tap();
    await page.getByTestId("sb-card").waitFor();
    await page.getByTestId("sb-card-open-sheet").tap();
    await page.getByTestId("sb-card").waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers && history.state?.sbNav?.tab === "quests" && history.state?.sbNav?.sel?.quests === "bob");

    // One Back returns to Problems (no dead Back from the card).
    await page.goBack();
    await page.waitForFunction(() => history.state?.sbNav?.tab === "problems");

    // L2: one more Back returns to Review at the scroll position we left.
    await page.goBack();
    await page.waitForFunction(() => history.state?.sbNav?.tab === "review");
    const restoredScroll = await page.evaluate(async () => {
      for (let i = 0; i < 10; i++) await new Promise((r) => requestAnimationFrame(r));
      return (document.querySelector(".sb-mock-tabs-scroll") || document.querySelector('[data-testid="storybook-view"]'))?.scrollTop ?? 0;
    });
    assert.ok(Math.abs(restoredScroll - scrolled) <= 2, `L2: Back after replaceCurrent restored Review scroll (${restoredScroll} vs ${scrolled})`);
    assert.equal(page.url(), reviewUrl, "Back lands cleanly on Review");

    // One Back steps from Review (depth 1) back to Storybook Home (depth 0), then leaves Storybook to appUrl (no dead Back from Show me).
    await page.goBack();
    await page.waitForFunction(() => history.state?.sb === "vibesquad" && (history.state?.sbNav == null || (history.state?.sbNav?.tab === "home" && history.state?.sbNav?.depth === 0)));
    await page.goBack();
    assert.equal(page.url(), appUrl, "M1: no dead Back after Show me / Open sheet");
    await page.goBack();
    await page.waitForURL("about:blank");
    assert.equal(page.url(), "about:blank", "no dead Back left anywhere");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }

  // Part B: M1 exact repro with fine-pointer 360x640 (focus opens CardPopover with "Open sheet →" when already on the target sheet).
  const fineCtx = await browser.newContext({ viewport: { width: 360, height: 640 }, deviceScaleFactor: 2, colorScheme: "dark" });
  await fineCtx.addInitScript(`try{
    localStorage.setItem("vs.skin", "final-mock");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.vibePicked", "1");
    const p = JSON.parse(localStorage.getItem("vs.prefs.v1") || "{}");
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ ...p, "app.theme": "dark", "app.vibe": "boring" }));
  }catch{}`);
  const finePage = await fineCtx.newPage();
  finePage.setDefaultTimeout(15_000);
  const fineErrors = [];
  finePage.on("pageerror", (e) => fineErrors.push(e.message));
  await finePage.route("**/api/teams*", (r) => r.fulfill({ json: { revision: "phone-back", teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "riffbot", name: "RiffBot", hub: true, paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] } }));
  await finePage.route("**/api/auth/status", (r) => r.fulfill({ json: { ok: true, owner: true, role: "owner", hostLabel: "Test PC" } }));
  await setupRoutes(finePage);
  try {
    await finePage.goto(`${baseUrl}/?demo=&riff=1&team=vibesquad&sb=vibesquad`, { waitUntil: "domcontentloaded" });
    await finePage.getByTestId("storybook-view").waitFor();
    const viewsBtn = finePage.getByTestId("sb-mock-views-btn");
    const viewsMenu = finePage.getByTestId("sb-mock-views-menu");

    // Go to Quests -> Quest web (trader "ada" is selected by default).
    await viewsBtn.click();
    await viewsMenu.waitFor();
    await finePage.getByTestId("sb-mock-view-quests").click();
    await finePage.getByRole("tab", { name: "Quest web" }).click();
    await finePage.getByRole("tab", { name: /^Ada\b/ }).click();
    await finePage.waitForFunction(() => history.state?.sbNav?.tab === "quests" && history.state?.sbNav?.questMode === "web" && history.state?.sbNav?.sel?.quests === "ada");
    const questDepth = await finePage.evaluate(() => history.state?.sbNav?.depth);

    // Scroll Ada's quest_step chip into view first (so focus-scroll doesn't dismiss the popover), then hover/focus -> CardPopover opens -> click "Open sheet →" (already on Ada's quest sheet).
    const stepChip = finePage.getByTestId("sb-chip-quest_step-step_1").first();
    await stepChip.waitFor();
    await stepChip.scrollIntoViewIfNeeded();
    await finePage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await stepChip.focus();
    await finePage.getByTestId("sb-card").waitFor();
    await finePage.getByTestId("sb-card-open-sheet").click();
    await finePage.getByTestId("sb-card").waitFor({ state: "detached" });
    await finePage.waitForFunction(() => !history.state?.__vsPhoneLayers);
    const afterStepOpen = await finePage.evaluate(() => history.state?.sbNav?.depth);
    assert.equal(afterStepOpen, questDepth, "M1: Open sheet on already-selected quest_step leaves no orphaned card entry");

    // Next Back MUST step back from the Ada selection immediately (NOT a dead Back).
    await finePage.goBack();
    await finePage.waitForFunction((d) => history.state?.sbNav?.depth === d - 1 && history.state?.sbNav?.sel?.quests === null, questDepth);
    assert.deepEqual(fineErrors, []);
  } finally { await fineCtx.close(); }
});

test("phone Back L1/L4: overlay pop preserves utility tab and synthetic popstate does not close layers", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, appUrl, errors } = await openPhone("?demo=&riff=1&team=vibesquad", {
    setupRoutes: async (p) => {
      await p.route("**/__vibesquad/return-digest*", (r) => r.fulfill({ json: { ok: true, items: [], generatedAt: new Date().toISOString() } }));
    },
  });
  try {
    // Switch to the Try utility tab and open the ⋯ menu.
    const tryTab = page.locator('.shell-v2-phone-tabs [role="tab"]', { hasText: "Try" });
    await tryTab.tap();
    assert.equal(await tryTab.getAttribute("aria-selected"), "true", "Try tab selected");
    await page.getByTestId("phone-more").tap();
    await page.getByTestId("phone-drawer").waitFor();
    const layerState = await page.evaluate(() => history.state?.__vsPhoneLayers);
    assert.ok(Array.isArray(layerState) && layerState.length === 1, "menu pushed one phone layer");

    // L4: bare synthetic popstate must NOT close the open menu.
    await page.evaluate(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    assert.equal(await page.getByTestId("phone-drawer").count(), 1, "L4: bare synthetic popstate keeps menu open");
    assert.deepEqual(await page.evaluate(() => history.state?.__vsPhoneLayers), layerState, "L4: bare synthetic popstate leaves layer stack intact");

    // L4: synthetic pushState(null) + PopStateEvent (like CommandPalette/App navigation) must NOT close the open menu.
    await page.evaluate(() => {
      history.pushState(null, "", location.href);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    assert.equal(await page.getByTestId("phone-drawer").count(), 1, "L4: pushState(null) + synthetic popstate keeps menu open");

    // Real Back returns to the menu's layer entry (menu still open), second real Back closes only the menu.
    await page.goBack();
    await page.waitForFunction((id) => history.state?.__vsPhoneLayers?.[0] === id, layerState[0]);
    assert.equal(await page.getByTestId("phone-drawer").count(), 1, "real Back to menu entry keeps menu open");
    await page.goBack();
    await page.getByTestId("phone-drawer").waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
    assert.equal(await tryTab.getAttribute("aria-selected"), "true", "Try tab preserved after closing menu");

    // L1: even when the URL under an open overlay carries ?agent=..., Back closing the overlay must NOT reset utilityTab.
    await page.evaluate(() => {
      const p = new URLSearchParams(location.search);
      p.set("agent", "rn-stale-l1");
      history.replaceState(history.state, "", `${location.pathname}?${p.toString()}${location.hash}`);
    });
    await page.getByTestId("phone-more").tap();
    await page.getByTestId("phone-drawer").waitFor();
    await page.goBack();
    await page.getByTestId("phone-drawer").waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
    assert.equal(await tryTab.getAttribute("aria-selected"), "true", "L1: Try tab preserved when overlay Back fires with ?agent= in URL");
    assert.equal(await page.getByTestId("phone-worker-finished-note").count(), 0, "L1: stale ?agent= did not pull off Try tab");

    // Back from base entry exits cleanly to about:blank (no dead Back left).
    assert.ok(page.url().startsWith(appUrl.split("?")[0]), "still on app before final Back");
    await page.goBack();
    await page.waitForURL("about:blank");
    assert.equal(page.url(), "about:blank", "no dead Back left after L1/L4 checks");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("phone Back over Try viewer preserves pending verdict and note state", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, errors } = await openPhone("?demo=&riff=1&team=vibesquad", {
    setupRoutes: async (p) => {
      await p.route("**/__vibesquad/return*", (r) => r.fulfill({
        json: {
          since: "2026-12-25T00:00:00.000Z",
          generatedAt: "2026-12-25T21:00:00.000Z",
          studioBudget: null,
          projects: [
            {
              projectId: "vibesquad",
              name: "VibeSquad",
              playable: [{ kind: "storybook", label: "Demo Build", href: "https://example.com/demo" }],
              changes: [],
              decisions: { openCount: 0, recentCount: 0 },
              status: { posture: "push", asleep: false, held: false, blockedCount: 0, budgetTracked: false, budget: "untracked", stoppedAtBudget: null },
            },
          ],
        },
      }));
    },
  });
  try {
    const tryTab = page.locator('.shell-v2-phone-tabs [role="tab"]', { hasText: "Try" });
    await tryTab.tap();
    const openBtn = page.locator('[data-testid="phone-try-card"] [data-try-open]').first();
    await openBtn.waitFor();
    await openBtn.tap();

    const viewer = page.getByTestId("phone-try-viewer");
    await viewer.waitFor();
    await viewer.getByRole("button", { name: "Send it back" }).tap();
    const noteInput = viewer.locator(".phone-try-note-input");
    await noteInput.fill("Needs a bigger button");

    // Open ⋯ menu over the Try viewer, then Back to close only the menu.
    await page.getByTestId("phone-more").tap();
    await page.getByTestId("phone-drawer").waitFor();
    await page.goBack();
    await page.getByTestId("phone-drawer").waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers && Boolean(history.state?.phoneTryViewer));

    assert.equal(await viewer.count(), 1, "Try viewer remains open");
    assert.equal(await noteInput.inputValue(), "Needs a bigger button", "pending send-back note survives overlay Back");

    // Next Back closes the Try viewer and clears pending/note; final Back exits cleanly.
    await page.goBack();
    await viewer.waitFor({ state: "detached" });
    assert.equal(await page.locator('[data-testid="phone-try-card"] .phone-try-note-input').count(), 0, "viewer Back clears pending/note");
    await page.goBack();
    await page.waitForURL("about:blank");
    assert.equal(page.url(), "about:blank", "no dead Back left after Try viewer");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("phone Back M1/L1: in-app synthetic nav clears single and stacked phone layers without stale Back", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const decisionItem = {
    id: "ny-00000000000000000991",
    kind: "yesno",
    source: "log",
    ask: "Ship synthetic nav fix?",
    squad: "vibesquad",
    lane: "android-app",
    ts: Date.now(),
  };
  const { context, page, appUrl, errors } = await openPhone("?demo=&riff=1&team=vibesquad", {
    setupRoutes: async (p) => {
      await p.route("**/__vibesquad/decisions", (r) => r.fulfill({
        json: { ok: true, items: [decisionItem], count: 1, agentsOk: true, generatedAt: new Date().toISOString() },
      }));
    },
  });
  try {
    const pickDecisionFromPalette = async () => {
      await page.keyboard.press("Control+k");
      const palette = page.locator(".cmd-palette");
      await palette.waitFor();
      await palette.locator("input").fill(decisionItem.ask);
      const row = palette.locator(".cmd-item", { hasText: decisionItem.ask }).first();
      await row.waitFor();
      await row.click();
      await page.keyboard.press("Enter");
      await palette.waitFor({ state: "detached" });
    };

    // 1. Single open layer (⋯ menu) -> DeskPalette decision jump closes layer and replaces entry cleanly.
    await page.getByTestId("phone-more").tap();
    await page.getByTestId("phone-drawer").waitFor();
    await pickDecisionFromPalette();
    await page.waitForFunction(() => new URLSearchParams(location.search).get("view") === "decisions");
    await page.getByTestId("phone-drawer").waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);

    await page.goBack();
    await page.waitForFunction((u) => location.href === u, appUrl);
    assert.equal(await page.getByTestId("phone-drawer").count(), 0, "Back from Decisions does not reopen closed menu");
    await page.goBack();
    await page.waitForURL("about:blank");
    assert.equal(page.url(), "about:blank", "no dead Back left after single-layer synthetic nav");

    // 2. Stacked layers (⋯ menu + Pair another device) -> DeskPalette decision jump closes both layers and unwinds history.
    await page.goto(appUrl, { waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-cockpit").waitFor();
    await page.getByTestId("phone-more").tap();
    await page.getByTestId("phone-pair-open").scrollIntoViewIfNeeded();
    await page.getByTestId("phone-pair-open").tap();
    await page.getByTestId("phone-pair-sheet").waitFor();
    await pickDecisionFromPalette();
    await page.waitForFunction(() => new URLSearchParams(location.search).get("view") === "decisions");
    await page.getByTestId("phone-pair-sheet").waitFor({ state: "detached" });
    await page.getByTestId("phone-drawer").waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);

    await page.goBack();
    await page.waitForFunction((u) => location.href === u, appUrl);
    assert.equal(await page.getByTestId("phone-drawer").count(), 0, "Back from Decisions does not reopen stacked menu");
    assert.equal(await page.getByTestId("phone-pair-sheet").count(), 0, "Back from Decisions does not reopen stacked pair sheet");
    await page.goBack();
    await page.waitForURL("about:blank");
    assert.equal(page.url(), "about:blank", "no dead Back left after stacked synthetic nav");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});
