// V1a overlap + contrast guard (docs/PLAN_OVERLAP_AUDIT_V1.md): runs scripts/ui-overlap.mjs against the demo app.
//
// SKIPPED unless UI_OVERLAP=1: it fails until V1b (layout fixes) and @art U4b (colour/line art) land, so it must
// not block the normal `npm test`. Run it with `UI_OVERLAP=1 node --test test/ui-overlap.test.mjs`
// (or `npm run ui:overlap` for the report only). Matrix = all four sizes (4k@1.2, 1080, 1280x800, 390x844), dark + light
// (~6 min); UI_OVERLAP_SIZES=4k,1080 narrows it for quick local runs, UI_OVERLAP_SURFACES=a,b slices by surface so each
// slice stays under the 9-min tool cap (run all slices, each must be green). Report: scratch/ui-overlap/report.{json,md}, shots: scratch/shots/v1a-*.
//
// decor-suspect (pixel background step through text) is warn-only, EXCEPT when it matches one of the owner-reported
// known hits: those always fail. The known-hit assertions below fail on ANY hit of any kind, allow-listed or not, so
// V1b has to fix them rather than allow-list them.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  DEFAULT_CLOSE_TIMEOUT_MS,
  DEFAULT_LAUNCH_TIMEOUT_MS,
  DEFAULT_STEP_TIMEOUT_MS,
  LOCK_WAIT_MS,
  VITE_BUILD_MS,
  browserSkipReason,
  closeBrowser,
  closeServer,
  ensureDist,
  findBrowser,
  installRoutes,
  resolvePlaywright,
  serveDist,
  withBrowserSession,
  withStepTimeout,
} from "../scripts/ui-overlap/env.mjs";

const on = process.env.UI_OVERLAP === "1";
const skip = on ? false : "set UI_OVERLAP=1 (fails until V1b + @art U4b land)";
const opts = { timeout: 1200000, skip };

let reportPromise = null;
async function getReport() {
  reportPromise ??= import("../scripts/ui-overlap.mjs").then(({ run }) => run({ sizes: process.env.UI_OVERLAP_SIZES || "4k,1080,800,mobile", surfaces: process.env.UI_OVERLAP_SURFACES || "" }));
  return reportPromise;
}
const describeHits = (hits) => hits.slice(0, 12).map((h) => `#${h.id} ${h.kind} [${h.split}] ${h.selector} (${h.occurrences.map((o) => `${o.surface}@${o.size}/${o.theme}`).slice(0, 3).join(", ")}): ${h.detail}`).join("\n");

test("ui overlap guard: no failing overlap / overflow / clipping / line-through-text / low-contrast hits", opts, async () => {
  const r = await getReport();
  const failing = r.hits.filter((h) => !h.allowed && !h.warn);
  assert.equal(failing.length, 0, `${failing.length} unique failing hits (see scratch/ui-overlap/report.md). First:\n${describeHits(failing)}`);
});

test("no owner-reported known hit reproduces (any kind, allow-list ignored)", opts, async () => {
  const r = await getReport();
  const bad = r.known.filter((k) => k.hitIds.length > 0);
  assert.equal(bad.length, 0, `known hits still reproducing: ${bad.map((k) => `${k.id} [${k.sizes.join(",")}]`).join("; ")}`);
});

test("composer MEDIUM chip (drawer-config-menu-btn) is clean on the composer surface, allow-list free", opts, async () => {
  const r = await getReport();
  const bad = r.hits.filter((h) => h.known.includes("r3-medium-auto-chip-line"));
  assert.equal(bad.length, 0, `composer chip hits (allow-list and warn status ignored):\n${describeHits(bad)}`);
  assert.ok(r.known.find((k) => k.id === "r3-medium-auto-chip-line"), "known-hit registry must keep the composer chip case");
});

test("settings header is clean, allow-list free", opts, async () => {
  const r = await getReport();
  const bad = r.hits.filter((h) => h.known.includes("r3-settings-header"));
  assert.equal(bad.length, 0, `settings header hits (allow-list and warn status ignored):\n${describeHits(bad)}`);
});

// Cheap and always meaningful when enabled: the allow-list may not mention these surfaces at all.
test("allow-list has no entries for the composer chip, chip row or settings header", { skip, timeout: DEFAULT_STEP_TIMEOUT_MS }, () => {
  const allow = JSON.parse(fs.readFileSync(new URL("../scripts/ui-overlap/allowlist.json", import.meta.url), "utf8")).allow;
  const forbidden = /drawer-config|config-summary|composer|subagent|settings|modal-head/i;
  const bad = allow.filter((a) => forbidden.test(`${a.selector ?? ""} ${a.other ?? ""} ${a.text ?? ""} ${a.surface ?? ""}`));
  assert.deepEqual(bad, [], "these hits must be fixed, not allow-listed");
});

test("no compact-by-default hit: no massive scroll, no overbearing menu (owner rule; reasoned allow-list entries are exempt)", opts, async () => {
  const r = await getReport();
  const bad = r.hits.filter((h) => !h.allowed && (h.kind === "compact-scroll" || h.kind === "compact-menu"));
  assert.equal(bad.length, 0, `${bad.length} compact-by-default hits:
${describeHits(bad)}`);
});

// Always-on (needs only a local Edge/Chrome + Playwright, skips without): the two compact geometry checks fire on a
// synthetic page and stay quiet on a compact one, at the thresholds documented in page-audit.js (scroll 2x + 1 viewport, menu 40%).
const AUDIT_SRC = fs.readFileSync(new URL("../scripts/ui-overlap/page-audit.js", import.meta.url), "utf8");
const pw = resolvePlaywright({ npx: false }), exe = findBrowser();
// Forge audit R8: a missing browser must never pass silently. Every browser-gated test carries this reason as its skip
// (node:test counts and prints skips), a stderr line says so once, and a dedicated test below is a counted skip, or a
// hard failure under UI_OVERLAP_REQUIRE_BROWSER=1.
const browserSkip = browserSkipReason({ pw, exe });
if (browserSkip) console.warn(`[ui-overlap] SKIPPED all browser-gated tests: ${browserSkip}`);
test("ui-overlap browser harness is available (a skip here means the geometry/click guards did NOT run)", { skip: browserSkip && process.env.UI_OVERLAP_REQUIRE_BROWSER !== "1" ? browserSkip : false, timeout: DEFAULT_STEP_TIMEOUT_MS }, () => {
  assert.ok(pw && exe, browserSkip || "browser harness missing");
});
// idea-309: every always-on browser test is bounded (node:test has no default timeout, so a wedged launch/page wait held the suite slot 30+ min).
// Budget: ensureDist lock wait 60s + vite build 150s (killed, lock released) + launch 60s < 300s, so a slow build fails with its own error first.
const STEP_MS = DEFAULT_STEP_TIMEOUT_MS;
const LAUNCH_MS = DEFAULT_LAUNCH_TIMEOUT_MS;
const CLOSE_MS = DEFAULT_CLOSE_TIMEOUT_MS;
const CLICK_CASE_MS = 90_000;
const CLICK_TEST_MS = LOCK_WAIT_MS + VITE_BUILD_MS + CLICK_CASE_MS + 90_000;
const fixtureHtml = (body) => `<!doctype html><body style="margin:0;height:100vh;overflow:hidden">${body}</body>`;
const BIG_LIST = `<div id="p" style="position:absolute;left:0;top:0;width:300px;height:300px;overflow-y:auto"><div style="height:2000px">rows</div></div>`;
const SMALL_LIST = `<div id="p" style="position:absolute;left:0;top:0;width:300px;height:300px;overflow-y:auto"><div style="height:500px">rows</div></div>`;
const BIG_MENU = `<div role="menu" id="m" style="position:absolute;left:0;top:0;width:90vw;height:80vh;background:#ccc">menu</div>`;
const SMALL_MENU = `<div role="menu" id="m" style="position:absolute;left:0;top:0;width:200px;height:240px;background:#ccc">menu</div>`;

test("compact guard: geometry checks fire on massive scrolls / overbearing menus and not on compact ones", { skip: browserSkip, timeout: CLICK_TEST_MS }, async (t) => {
  await withBrowserSession(
    { signal: t.signal, chromium: pw.chromium, exe, ensure: false, serve: false, stepTimeoutMs: STEP_MS },
    async ({ step, openPage }) => {
      const { context, page } = await openPage({
        label: "compact-guard",
        contextOptions: { viewport: { width: 1280, height: 720 } },
        routes: false,
        url: null,
        defaultTimeout: STEP_MS,
      });
      try {
        const kinds = async (label, body) => {
          await step(`${label}: setContent`, () => page.setContent(fixtureHtml(body)));
          const res = await step(`${label}: page-audit`, () =>
            page.evaluate(`(${AUDIT_SRC})(${JSON.stringify({ tolerance: 2, rootSelectors: null })})`),
          );
          return res.hits.filter((h) => h.kind.startsWith("compact-"));
        };
        const scroll = await kinds("big-list", BIG_LIST);
        assert.deepEqual(scroll.map((h) => h.kind), ["compact-scroll"], "2000px list in a 300px panel (6.7x, > viewport) is a massive scroll");
        assert.equal(scroll[0].split, "ours");
        assert.deepEqual(await kinds("small-list", SMALL_LIST), [], "500px in a 300px panel (1.7x, under one viewport) is compact");
        const menu = await kinds("big-menu", BIG_MENU);
        assert.deepEqual(menu.map((h) => h.kind), ["compact-menu"], "a 90vw x 80vh menu covers 72% of the viewport");
        assert.deepEqual(await kinds("small-menu", SMALL_MENU), [], "a 200x240 menu is compact");
      } finally {
        await withStepTimeout("context.close", () => context.close(), CLOSE_MS).catch(() => {});
      }
    },
  );
});

// Click audit 1109 (docs/PLAN_CLICK_AUDIT_1109.md, block A3): one test per FAIL row from A1 (17 rows).
// Clicks the control in takeover / hub / compact and asserts the view is unchanged and the menu/popover is open and unclipped.
const activeChildHandles = () =>
  typeof process._getActiveHandles === "function"
    ? new Set(process._getActiveHandles().filter((h) => h && Number.isInteger(h.pid) && typeof h.kill === "function"))
    : new Set();
const clickSkip = browserSkip;
let clickEnvPromise = null;
let clickCleanupPromise = null;
let clickForceClose = false;
let clickPreLaunchKids = null;
const clickSpawnedKids = new Set();
const captureClickKids = () => {
  if (!clickPreLaunchKids) return [];
  for (const h of activeChildHandles()) {
    if (!clickPreLaunchKids.has(h)) clickSpawnedKids.add(h);
  }
  return [...clickSpawnedKids];
};
const clickPartial = {}; // server/browser/context as soon as they exist, so teardown can close them even when getClickEnv rejects or hangs
const closeClickEnv = (force = false) => {
  if (!clickEnvPromise && !clickPartial.server && !clickPartial.browser) return Promise.resolve();
  clickCleanupPromise ??= (async () => {
    if (!force && clickPartial.context) {
      await withStepTimeout("context.close", () => clickPartial.context.close(), CLOSE_MS).catch(() => {});
    }
    await Promise.all([
      closeServer(clickPartial.server, CLOSE_MS),
      closeBrowser(clickPartial.browser, { timeoutMs: CLOSE_MS, force, extraProcs: captureClickKids() }),
    ]);
  })();
  return clickCleanupPromise;
};
async function getClickEnv(signal) {
  if (!clickEnvPromise) {
    clickEnvPromise = (async () => {
      const step = (label, work, ms = STEP_MS) => withStepTimeout(label, work, ms, { signal });
      try {
        await step("ensureDist", () => ensureDist(), LOCK_WAIT_MS + VITE_BUILD_MS + 5_000);
        const { server, baseUrl } = await step("serveDist", () => serveDist());
        clickPartial.server = server;
        clickPreLaunchKids = activeChildHandles();
        const launchPromise = Promise.resolve().then(() =>
          pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"], timeout: LAUNCH_MS }),
        );
        launchPromise.then(
          (b) => { if (clickForceClose || signal?.aborted) void closeBrowser(b, { timeoutMs: CLOSE_MS, force: true, extraProcs: captureClickKids() }); },
          () => {},
        );
        const browser = await step("chromium.launch", () => launchPromise, LAUNCH_MS + 2_000);
        clickPartial.browser = browser;
        captureClickKids();
        const context = await step("browser.newContext", () => browser.newContext({ viewport: { width: 1920, height: 1080 } }));
        clickPartial.context = context;
        context.setDefaultTimeout?.(STEP_MS);
        context.setDefaultNavigationTimeout?.(STEP_MS);
        await step("context.addInitScript", () =>
          context.addInitScript(`try { localStorage.setItem("vs.vibeMigratedNormal", "1"); const p = JSON.parse(localStorage.getItem("vs.prefs.v1") || "{}"); localStorage.setItem("vs.prefs.v1", JSON.stringify({ ...p, "app.vibe": "fun" })); } catch {}`),
        ); // B9: Normal is the default; these click-audit rows target Psycho
        await step("installRoutes", () => installRoutes(context));
        const page = await step("context.newPage", () => context.newPage());
        page.setDefaultTimeout?.(STEP_MS);
        page.setDefaultNavigationTimeout?.(STEP_MS);
        return { server, baseUrl, browser, context, page };
      } catch (err) {
        clickForceClose = true;
        await closeClickEnv(true);
        throw err;
      }
    })();
  }
  return clickEnvPromise;
}

const clickAudit = (label, fn) => async (t) => {
  const onAbort = () => { clickForceClose = true; };
  t.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await getClickEnv(t.signal);
    await withStepTimeout(label, () => fn(t), CLICK_CASE_MS, { signal: t.signal });
  } catch (err) {
    if (/timed out after \d+ms|aborted/.test(String(err?.message ?? ""))) clickForceClose = true;
    throw err;
  } finally {
    t.signal?.removeEventListener("abort", onAbort);
  }
};

after(async () => {
  await closeClickEnv(clickForceClose);
}, { timeout: 30_000 });

let bootDone = false;
async function ensureBooted(page, baseUrl) {
  if (bootDone) return;
  await page.goto(`${baseUrl}/?demo=1&riff=1`, { waitUntil: "domcontentloaded" });
  const homeTile = page.locator('[data-testid="squad-home-tile-vibesquad"] .squad-home-tile-name');
  if (await homeTile.isVisible().catch(() => false)) {
    await homeTile.click();
    await page.locator('[data-testid="pin-grid"]').waitFor({ state: "visible", timeout: 6000 });
  }
  bootDone = true;
}

async function openHubSky(page, baseUrl, takeover = null) {
  await ensureBooted(page, baseUrl);
  const onHub = await page.locator('[data-testid="sky-zones"]').count();
  if (!onHub) {
    await page.locator('[data-testid="sidebar-riffbot-vibesquad"]').locator("visible=true").first().click();
    await page.locator('[data-testid="sky-zones"]').waitFor({ state: "visible", timeout: 8000 });
  }
  await page.evaluate(() => {
    const m = document.querySelector('[data-testid="drawer-config-menu"]');
    if (m) m.removeAttribute("open");
  });
  await page.mouse.click(2, 2);
  const curOpen = await page.locator('[data-testid="sky-zones"]').getAttribute("data-open");
  if (curOpen !== "none") {
    await page.keyboard.press("Escape");
    await page.locator('[data-testid="sky-zones"][data-open="none"]').waitFor({ state: "visible", timeout: 5000 });
  }
  if (takeover) {
    await page.locator(`[data-testid="sky-face-hit-${takeover}"]`).click();
    await page.locator(`[data-testid="sky-zones"][data-open="${takeover}"]`).waitFor({ state: "visible", timeout: 5000 });
  }
}

// Compact lane = the hub lane's Buddy chat. PLAN_PSYCHO_SIDEBAR_HUB U1: the hub home has no PinRail and no PinGrid tile, so the way in is the
// Buddy character on the Office Tower; that opens the chat with the PinRail (Active Buddy card) and the compact bar.
async function openCompactLane(page, baseUrl) {
  await ensureBooted(page, baseUrl);
  const onHub = await page.locator('[data-testid="sky-zones"]').count();
  if (onHub) {
    await page.locator('[data-testid="sq-floor-char-demo-bs-vs"]').click();
    await page.locator('[data-testid="sky-zones"]').waitFor({ state: "detached", timeout: 5000 });
  }
  await page.locator('[data-testid="pin-focus-bar"] [data-testid="drawer-config-menu-btn"]').waitFor({ state: "visible", timeout: 8000 });
  await page.evaluate(() => {
    const m = document.querySelector('[data-testid="drawer-config-menu"]');
    if (m) m.removeAttribute("open");
  });
  await page.mouse.click(2, 2);
}

async function ensureMoreExpanded(page) {
  const sandboxBtn = page.locator('.pin-rail-active-inspector [data-testid="drawer-sandbox-btn"]');
  if (!(await sandboxBtn.isVisible().catch(() => false))) {
    await page.locator('.pin-rail-active-inspector [data-testid="drawer-more-toggle"]').click();
  }
}

async function assertElementUnclipped(page, selector) {
  const hit = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return { ok: false, reason: "missing" };
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + Math.min(r.height / 2, 24);
    const topEl = document.elementFromPoint(cx, cy);
    const inside = !!topEl && (el === topEl || el.contains(topEl));
    return {
      ok: inside && r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= window.innerWidth,
      inside,
      rect: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height) },
      vw: window.innerWidth,
      topHit: topEl ? `${topEl.tagName}.${topEl.className}` : null,
    };
  }, selector);
  assert.ok(hit.ok, `expected ${selector} open & unclipped inside viewport, got ${JSON.stringify(hit)}`);
}

async function assertPageClickable(page, { hub = true } = {}) {
  await assertElementUnclipped(page, '[data-testid="pin-focus-bar"] [data-testid="drawer-config-menu-btn"]');
  if (hub) {
    await assertElementUnclipped(page, '[data-testid="sky-face-hit-riffbot"]');
  }
}

async function assertHubMultiPointClickable(page) {
  await page.locator('[data-testid="sky-takeover"]').waitFor({ state: "detached", timeout: 2000 });
  await assertElementUnclipped(page, '[data-testid="sky-face-hit-riffbot"]');
  await assertElementUnclipped(page, '[data-testid="sky-face-hit-overlord"]');
  // Hub home at rest (U1): the TVs + tower own the width, so there is no PinRail and no compact drawer bar controls to reach (they exist only
  // while a TV is taken over or a Buddy chat is open; those states are covered by the takeover / compact tests).
  await page.locator('[data-testid="pin-rail"]').waitFor({ state: "detached", timeout: 3000 }); // the rail steps aside a beat after the takeover closes
  assert.equal(await page.locator('[data-testid="pin-focus-bar"] [data-testid="drawer-config-menu-btn"]').count(), 0, "no drawer controls on the hub home at rest");
  await assertElementUnclipped(page, '[data-testid="hub-pages"] .sq-floor-stage');
  const leftover = await page.evaluate(() => {
    const detailsOpen = !!document.querySelector('[data-testid="drawer-config-menu"][open]');
    const takeoverOverlay = !!document.querySelector('[data-testid="sky-takeover"]');
    const sky = document.querySelector('[data-testid="sky-zones"]');
    const openCls = sky ? sky.classList.contains("is-open") || sky.classList.contains("is-open-riffbot") || sky.classList.contains("is-open-overlord") : false;
    return { detailsOpen, takeoverOverlay, openCls, dataOpen: sky?.getAttribute("data-open") };
  });
  assert.deepEqual(leftover, { detailsOpen: false, takeoverOverlay: false, openCls: false, dataOpen: "none" });
}

test("click-audit A0: data-sky-owner portal targets + SKY_POPOVER_SELECTOR + page stays clickable at all hub points after thinking change & every sky exit path", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A0", async () => {
  const { SKY_POPOVER_SELECTOR, SKY_OWNER_SELECTOR } = await import("../src/skyZonesLogic.ts");
  for (const sel of ["[data-sky-owner]", ".drawer-head-compact", ".drawer-config-popover"]) {
    assert.ok(SKY_POPOVER_SELECTOR.includes(sel), `SKY_POPOVER_SELECTOR must include ${sel}`);
  }
  assert.equal(SKY_OWNER_SELECTOR.includes(".pin-rail-active-buddy"), false, "SKY_OWNER_SELECTOR must not match whole .pin-rail-active-buddy card");

  const { page, baseUrl } = await getClickEnv();
  await openHubSky(page, baseUrl, "riffbot");
  await page.locator(".pin-focus-slot[data-sky-owner]").waitFor({ state: "attached", timeout: 5000 }); // the rail mounts a beat after the takeover opens
  assert.ok(await page.locator(".pin-focus-slot[data-sky-owner]").count(), "barSlot (.pin-focus-slot) must carry data-sky-owner");
  assert.ok(await page.locator(".pin-rail-active-inspector[data-sky-owner]").count(), "cardSlot (.pin-rail-active-inspector) must carry data-sky-owner");

  // Exit path 1 (Escape): take over RiffBot, open ⚙, change thinking level, exit with Escape, probe all hub points.
  await page.locator('[data-testid="pin-focus-bar"] [data-testid="drawer-config-menu-btn"]').click();
  await assertElementUnclipped(page, ".drawer-config-popover");
  await assertElementUnclipped(page, '[data-testid="drawer-thinking-select"]');
  await page.locator('[data-testid="drawer-thinking-select"]').selectOption("high");
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "riffbot");
  await page.keyboard.press("Escape"); // closes <details open> first
  assert.equal(await page.locator('[data-testid="drawer-config-menu"]').evaluate((el) => el.hasAttribute("open")), false);
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "riffbot");
  await page.keyboard.press("Escape"); // closes takeover to 50/50
  await assertHubMultiPointClickable(page);

  // Exit path 2 (outside click while <details open> after thinking change): closes both <details> and takeover.
  await page.locator('[data-testid="sky-face-hit-riffbot"]').click();
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "riffbot");
  await page.locator('[data-testid="pin-focus-bar"] [data-testid="drawer-config-menu-btn"]').click();
  await page.locator('[data-testid="drawer-thinking-select"]').selectOption("low");
  await page.mouse.click(2, 2);
  await assertHubMultiPointClickable(page);

  // Exit path 3 (left TV face click while <details open> after thinking change): closes both <details> and takeover.
  await page.locator('[data-testid="sky-face-hit-riffbot"]').click();
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "riffbot");
  await page.locator('[data-testid="pin-focus-bar"] [data-testid="drawer-config-menu-btn"]').click();
  await page.locator('[data-testid="drawer-thinking-select"]').selectOption("medium");
  await page.locator('[data-testid="sky-face-hit-riffbot"]').click();
  await assertHubMultiPointClickable(page);

  // Exit path 4 (takeover-off ✕ button after thinking change): closes takeover and leaves 50/50 clickable.
  await page.locator('[data-testid="sky-face-hit-riffbot"]').click();
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "riffbot");
  await page.locator('[data-testid="pin-focus-bar"] [data-testid="drawer-config-menu-btn"]').click();
  await page.locator('[data-testid="drawer-thinking-select"]').selectOption("high");
  await page.keyboard.press("Escape"); // close <details> popover
  await page.locator('[data-testid="sky-chat-close-riffbot"]').click();
  await assertHubMultiPointClickable(page);
}));

test("click-audit M1 & M2: real outside clicks close takeover, and Overlord takeover does not leak into shared panes state", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit M1 & M2", async () => {
  const { page, baseUrl } = await getClickEnv();
  await openHubSky(page, baseUrl, "overlord");
  await page.locator('.pin-focus-slot[data-sky-owner="demo-hub-overlord"]').waitFor({ state: "attached", timeout: 5000 }); // the rail mounts a beat after the takeover opens

  // M2: Overlord takeover must not add demo-hub-overlord to shared panes leftTabs or leftActiveId
  const panesDuring = await page.evaluate(() => JSON.parse(localStorage.getItem("vs.panes.v1") || "{}"));
  assert.notEqual(panesDuring.leftActiveId, "demo-hub-overlord", "Overlord sky takeover must not overwrite shared panes.leftActiveId");
  assert.equal((panesDuring.leftTabs || []).includes("demo-hub-overlord"), false, "Overlord sky takeover must not add Overlord tab to shared panes.leftTabs");

  // M1: clicking outside .pin-rail-active-inspector on .pin-rail-active-head closes Overlord takeover
  await page.locator(".pin-rail-active-head").click();
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "none");
  await assertHubMultiPointClickable(page); // closing the takeover returns to the rail-less hub home, so the slot owner is gone with the rail
}));

test("click-audit A3 #1: drawer-config-menu-btn in takeover opens unclipped, keeps takeover, and closes on outside/Escape", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A3 #1", async () => {
  const { page, baseUrl } = await getClickEnv();
  await openHubSky(page, baseUrl, "riffbot");
  await page.locator('[data-testid="pin-focus-bar"] [data-testid="drawer-config-menu-btn"]').click();
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "riffbot");
  assert.equal(await page.locator('[data-testid="drawer-config-menu"]').evaluate((el) => el.hasAttribute("open")), true);
  await assertElementUnclipped(page, ".drawer-config-popover");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator('[data-testid="drawer-config-menu"]').evaluate((el) => el.hasAttribute("open")), false);
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "riffbot");
  await assertPageClickable(page);
}));

test("click-audit A3 #2: hub home at rest has no drawer config menu or PinRail (it lives in takeover / Buddy chat)", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A3 #2", async () => {
  const { page, baseUrl } = await getClickEnv();
  await openHubSky(page, baseUrl, null);
  await assertHubMultiPointClickable(page);
}));

test("click-audit A3 #3: drawer-config-menu-btn in compact closes on outside click and Escape without exiting pin-focus", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A3 #3", async () => {
  const { page, baseUrl } = await getClickEnv();
  await openCompactLane(page, baseUrl);
  await page.locator('[data-testid="pin-focus-bar"] [data-testid="drawer-config-menu-btn"]').click();
  await assertElementUnclipped(page, ".drawer-config-popover");
  await page.mouse.click(2, 2);
  assert.equal(await page.locator('[data-testid="drawer-config-menu"]').evaluate((el) => el.hasAttribute("open")), false);
  await page.locator('[data-testid="pin-focus-bar"] [data-testid="drawer-config-menu-btn"]').click();
  assert.equal(await page.locator('[data-testid="drawer-config-menu"]').evaluate((el) => el.hasAttribute("open")), true);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator('[data-testid="drawer-config-menu"]').evaluate((el) => el.hasAttribute("open")), false);
  assert.equal(await page.locator('[data-testid="pin-focus-bar"]').count(), 1, "must stay in compact pin-focus view on Escape");
  await assertPageClickable(page, { hub: false });
}));

test("click-audit A3 #4: drawer-thinking-select in takeover is reachable and keeps takeover & menu open", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A3 #4", async () => {
  const { page, baseUrl } = await getClickEnv();
  await openHubSky(page, baseUrl, "riffbot");
  await page.locator('[data-testid="pin-focus-bar"] [data-testid="drawer-config-menu-btn"]').click();
  await assertElementUnclipped(page, '[data-testid="drawer-thinking-select"]');
  await page.locator('[data-testid="drawer-thinking-select"]').click();
  await page.locator('[data-testid="drawer-thinking-select"]').selectOption("high");
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "riffbot");
  assert.equal(await page.locator('[data-testid="drawer-config-menu"]').evaluate((el) => el.hasAttribute("open")), true);
  await page.keyboard.press("Escape");
  await assertPageClickable(page);
}));

test("click-audit A3 #5: hub home at rest has no thinking select (reachable in takeover, covered by #4)", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A3 #5", async () => {
  const { page, baseUrl } = await getClickEnv();
  await openHubSky(page, baseUrl, null);
  await assertHubMultiPointClickable(page);
}));

test("click-audit A3 #8: drawer-mode-select in takeover is reachable and keeps takeover & menu open", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A3 #8", async () => {
  const { page, baseUrl } = await getClickEnv();
  await openHubSky(page, baseUrl, "riffbot");
  await page.locator('[data-testid="pin-focus-bar"] [data-testid="drawer-config-menu-btn"]').click();
  await assertElementUnclipped(page, '[data-testid="drawer-mode-select"]');
  await page.locator('[data-testid="drawer-mode-select"]').click();
  await page.locator('[data-testid="drawer-mode-select"]').selectOption("plan");
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "riffbot");
  assert.equal(await page.locator('[data-testid="drawer-config-menu"]').evaluate((el) => el.hasAttribute("open")), true);
  await page.keyboard.press("Escape");
  await assertPageClickable(page);
}));

test("click-audit A3 #9: hub home at rest has no mode select (reachable in takeover, covered by #8)", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A3 #9", async () => {
  const { page, baseUrl } = await getClickEnv();
  await openHubSky(page, baseUrl, null);
  await assertHubMultiPointClickable(page);
}));

test("click-audit A3 #12: drawer-provider-select in takeover keeps takeover and binds to Overlord on Overlord TV takeover", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A3 #12", async () => {
  const { page, baseUrl } = await getClickEnv();
  await openHubSky(page, baseUrl, "overlord");
  assert.equal(await page.locator('[data-testid="pin-focus-bar"] .drawer-head-compact-title').count(), 1, "compact header must bind to Overlord on Overlord TV takeover");
  await page.locator('[data-testid="pin-focus-bar"] [data-testid="drawer-provider-select"]').click();
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "overlord");
  await assertPageClickable(page);
}));

test("click-audit A3 #16: drawer-model-select and custom input in takeover keep takeover open", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A3 #16", async () => {
  const { page, baseUrl } = await getClickEnv();
  await openHubSky(page, baseUrl, "riffbot");
  await page.locator('[data-testid="pin-focus-bar"] [data-testid="drawer-model-select"]').click();
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "riffbot");
  await page.locator('[data-testid="pin-focus-bar"] [data-testid="drawer-model-select"]').selectOption("__custom__");
  await page.locator('[data-testid="pin-focus-bar"] [data-testid="drawer-model-input"]').click();
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "riffbot");
  await assertPageClickable(page);
}));

test("click-audit A3 #20: brainstorm-park-inbox-btn in takeover opens inbox popover and keeps takeover", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A3 #20", async () => {
  const { page, baseUrl } = await getClickEnv();
  await openHubSky(page, baseUrl, "riffbot");
  await page.locator('.pin-rail-active-inspector [data-testid="brainstorm-park-inbox-btn"]').click();
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "riffbot");
  assert.equal(await page.locator('[data-testid="brainstorm-inbox-popover"]').isVisible(), true);
  await page.keyboard.press("Escape");
  await assertPageClickable(page);
}));

test("click-audit A3 #22: btn-brainstorm-summary in takeover opens summary preview and keeps takeover", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A3 #22", async () => {
  const { page, baseUrl } = await getClickEnv();
  await openHubSky(page, baseUrl, "riffbot");
  await page.locator(".pin-rail-active-inspector .btn-brainstorm-summary").click();
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "riffbot");
  assert.equal(await page.locator(".pin-rail-active-inspector .brainstorm-summary-preview").isVisible(), true);
  await assertPageClickable(page);
}));

test("click-audit A3 #24: drawer-more-toggle in takeover expands secondary tools and keeps takeover", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A3 #24", async () => {
  const { page, baseUrl } = await getClickEnv();
  await openHubSky(page, baseUrl, "riffbot");
  await ensureMoreExpanded(page);
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "riffbot");
  assert.equal(await page.locator('.pin-rail-active-inspector [data-testid="drawer-sandbox-btn"]').isVisible(), true);
  await assertPageClickable(page);
}));

test("click-audit A3 #26: drawer-sandbox-btn in takeover opens unclipped sandbox panel inside viewport and keeps takeover", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A3 #26", async () => {
  const { page, baseUrl } = await getClickEnv();
  await openHubSky(page, baseUrl, "riffbot");
  await ensureMoreExpanded(page);
  await page.locator('.pin-rail-active-inspector [data-testid="drawer-sandbox-btn"]').click();
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "riffbot");
  await assertElementUnclipped(page, '[data-testid="drawer-sandbox-panel"]');
  await page.locator('.pin-rail-active-inspector [data-testid="drawer-sandbox-btn"]').click();
  await assertPageClickable(page);
}));

test("click-audit A3 #27: hub home at rest has no sandbox button (reachable in takeover, covered by #26)", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A3 #27", async () => {
  const { page, baseUrl } = await getClickEnv();
  await openHubSky(page, baseUrl, null);
  await assertHubMultiPointClickable(page);
}));

test("click-audit A3 #28: drawer-sandbox-btn in compact opens unclipped sandbox panel inside viewport", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A3 #28", async () => {
  const { page, baseUrl } = await getClickEnv();
  await openCompactLane(page, baseUrl);
  await ensureMoreExpanded(page);
  await page.locator('.pin-rail-active-inspector [data-testid="drawer-sandbox-btn"]').click();
  assert.equal(await page.locator('[data-testid="pin-focus-bar"]').count(), 1);
  await assertElementUnclipped(page, '[data-testid="drawer-sandbox-panel"]');
  await page.locator('.pin-rail-active-inspector [data-testid="drawer-sandbox-btn"]').click();
  await assertPageClickable(page, { hub: false });
}));

test("click-audit A3 #30: drawer-export-btn in takeover opens export options and keeps takeover open", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A3 #30", async () => {
  const { page, baseUrl } = await getClickEnv();
  await openHubSky(page, baseUrl, "riffbot");
  await ensureMoreExpanded(page);
  await page.locator('.pin-rail-active-inspector [data-testid="drawer-export-btn"]').click();
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "riffbot");
  assert.equal(await page.locator('.pin-rail-active-inspector [data-testid="drawer-export-md"]').isVisible(), true);
  await assertPageClickable(page);
}));

test("click-audit A3 #32: AgentTitleEdit in Overlord takeover opens inline rename input and keeps takeover", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A3 #32", async () => {
  const { page, baseUrl } = await getClickEnv();
  await openHubSky(page, baseUrl, "overlord");
  const titleSpan = page.locator('[data-testid="pin-focus-bar"] .drawer-head-compact-title span[title="Double-click to rename"]');
  await titleSpan.waitFor({ state: "visible", timeout: 5000 }); // the rail (and with it the bar slot) mounts a beat after the takeover opens
  assert.equal(await titleSpan.count(), 1, "Overlord title span must be rendered in compact header");
  await titleSpan.dblclick();
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "overlord");
  assert.equal(await page.locator('[data-testid="pin-focus-bar"] [data-testid="inline-rename-input"]').isVisible(), true);
  await page.keyboard.press("Escape");
  // Escape cancels the rename and exits the takeover (same as every other takeover exit), landing on the rail-less hub home.
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "none");
  await assertHubMultiPointClickable(page);
}));

test("click-audit A3 #35-39: sky/hub controls (both panels open/closed, composer-more-tab, sky-idle Spin Up, Escape & outside clicks) keep page clickable", { skip: clickSkip, timeout: CLICK_TEST_MS }, clickAudit("click-audit A3 #35-39", async () => {
  const { page, baseUrl } = await getClickEnv();

  // #35 & #37: RiffBot takeover + composer-more-tab ◂ menu + close
  await openHubSky(page, baseUrl, "riffbot");
  await page.locator('[data-testid="sky-chat-riffbot"] [data-testid="composer-more-btn"]').click();
  await assertElementUnclipped(page, '[data-testid="composer-more-menu"]');
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "riffbot");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator('[data-testid="composer-more-menu"]').count(), 0);
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "riffbot");
  await page.locator('[data-testid="sky-chat-close-riffbot"]').click();
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "none");
  await assertHubMultiPointClickable(page);

  // #36 & #37 & #39: Overlord takeover + composer-more-tab ◂ menu + Escape/outside exit
  await page.locator('[data-testid="sky-face-hit-overlord"]').click();
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "overlord");
  await page.locator('[data-testid="sky-chat-overlord"] [data-testid="composer-more-btn"]').click();
  await assertElementUnclipped(page, '[data-testid="composer-more-menu"]');
  await page.keyboard.press("Escape");
  assert.equal(await page.locator('[data-testid="composer-more-menu"]').count(), 0);
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "overlord");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator('[data-testid="sky-zones"]').getAttribute("data-open"), "none");
  await assertHubMultiPointClickable(page);

  // #38: sky-idle Spin Up buttons unclipped via elementFromPoint
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${baseUrl}/?demo=1`, { waitUntil: "domcontentloaded" });
  bootDone = false;
  const homeTile = page.locator('[data-testid="squad-home-tile-vibesquad"] .squad-home-tile-name');
  if (await homeTile.isVisible().catch(() => false)) {
    await homeTile.click();
  }
  if (!(await page.locator('[data-testid="sky-zones"]').count())) {
    await page.locator('[data-testid="sidebar-riffbot-vibesquad"]').locator("visible=true").first().click();
  }
  await page.locator('[data-testid="sky-start-riffbot"]').waitFor({ state: "visible", timeout: 8000 });
  await assertElementUnclipped(page, '[data-testid="sky-start-riffbot"]');
  await assertElementUnclipped(page, '[data-testid="sky-start-overlord"]');
}));
