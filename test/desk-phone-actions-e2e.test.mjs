// @desk phone-actions (idea-2800, idea-2801; docs/PLAN_DESK_PHONE_ACTIONS.md): the phone shell (<=600px) hosts typed owner action cards.
// Approve a fixture sweep / catch-up / waiver card at 390x844 through the SAME owner-only preview-hash-bound routes; no content under the top bar.
// A Playwright/browser SKIP is not a pass: when the browser is unavailable this test FAILS unless VS_ALLOW_E2E_SKIP=1.
import "./setup/hermetic.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, ensureDist, findBrowser, resolvePlaywright, browserSkipReason, shotsDir, cleanupShotsDir, withStepTimeout, closeBrowser, closeServer } from "../scripts/ui-overlap/env.mjs";

const SHOTS = shotsDir("phone-actions");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
let pw, exe, server, baseUrl, browser, unavailable;

before(async () => {
  pw = resolvePlaywright({ npx: false });
  exe = findBrowser();
  const why = browserSkipReason({ pw, exe });
  if (why) { unavailable = why; return; }
  await withStepTimeout("ensureDist", () => ensureDist(), 330_000);
  mkdirSync(SHOTS, { recursive: true });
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
  cleanupShotsDir(SHOTS);
  await Promise.all([closeBrowser(browser, { force: true }), closeServer(server)]);
});

// Hashes must satisfy the real validator (server/owner-actions.mjs validateOwnerActionApproval: 64 lowercase hex).
const H1 = "a".repeat(64), H2 = "b".repeat(64), H3 = "c".repeat(64);
const sweepItem = { id: "ny-00000000000000000901", kind: "action", source: "log", ask: "Scratch budget exceeded", squad: "vibesquad", lane: "desk", ts: Date.now(), structured: true, action: { verb: "sweep-apply", args: { project: "VibeSquad" } } };
const catchItem = { id: "ny-00000000000000000902", kind: "action", source: "log", ask: "Shared main is behind origin/master", squad: "vibesquad", lane: "desk", ts: Date.now(), structured: true, action: { verb: "catch-up-shared-main", args: {} } };

const waiverItem = { id: "ny-00000000000000000903", kind: "action", source: "log", ask: "Tier A review needs a waiver", squad: "vibesquad", lane: "desk", ts: Date.now(), structured: true, action: { verb: "review-waiver", args: { team: "vibesquad", lane: "desk", branch: "desk-phone-actions", reason: "Reviewer family capped" } } };

async function openPhone(theme, width, height, items, setup, { demo = true, shell = "v2", vibe = "boring" } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, colorScheme: theme, hasTouch: true, isMobile: true });
  await context.addInitScript(`try{ localStorage.setItem("vs.skin", ${JSON.stringify(shell === "v2" && vibe === "boring" ? "final-mock" : "off")}); localStorage.setItem("vs.shell", ${JSON.stringify(shell)}); localStorage.setItem("vs.vibePicked","1"); ${vibe === "fun" ? 'localStorage.setItem("vs.vibeMigratedNormal","1");' : ""} const p=JSON.parse(localStorage.getItem("vs.prefs.v1")||"{}"); localStorage.setItem("vs.prefs.v1", JSON.stringify({...p,"app.theme":"${theme}","app.vibe":${JSON.stringify(vibe)}})); }catch{}`);
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const live = [...items];
  await page.route("**/__vibesquad/decisions", (route) => route.fulfill({ json: { ok: true, items: live, count: live.length, agentsOk: true, generatedAt: new Date().toISOString() } }));
  if (setup) page.__proposals = await setup(page);
  else await page.route("**/__vibesquad/proposals/find*", (route) => route.fulfill({ json: { ok: true, items: [] } }));
  await page.goto(`${baseUrl}/${demo ? "?demo=" : ""}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("phone-cockpit").waitFor({ timeout: 20_000 });
  return { context, page, live };
}

const needsTab = (page) => page.getByRole("tablist", { name: "Cockpit", exact: true }).getByRole("tab", { name: /^Needs you/ });
const chatTab = (page) => page.getByRole("tablist", { name: "Cockpit", exact: true }).getByRole("tab", { name: "Chat", exact: true });
const needsBadge = (tab) => tab.locator(".shell-v2-decide-count");
const actionResult = (page) => page.locator('[data-testid="phone-action-result"], [data-testid="sweep-result"], [data-testid="catch-up-result"], [data-testid="waiver-result"]');

async function slideConfirm(page, track, fraction = 1) {
  await track.scrollIntoViewIfNeeded();
  const handle = await track.locator(".phone-action-slide-handle").boundingBox();
  const { width } = await track.boundingBox();
  assert.ok(handle.width >= 44 && handle.height >= 44, `slide handle >= 44px (${JSON.stringify(handle)})`);
  const x = Math.round(handle.x + handle.width / 2);
  const y = Math.round(handle.y + handle.height / 2);
  const endX = x + Math.round((width - handle.width - 2) * fraction);
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: endX, y }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach();
  }
}

// Proposal fixtures (idea-2800 M1): the same pending feed + revision-bound authorize route the desktop Decide uses.
const propFixture = () => ({ laneId: "main-game", authorizationState: "none", proposal: { id: "prop-aaaa0001", title: "Fixture prop-aaaa0001", summary: "S", status: "open", revision: 2, promise: { kind: "deliver", direction: "Ship the fixture", spendingLimit: { maxUnits: 11, maxUsd: 600, maxTokens: 2e6 } } } });
async function mockProposals(page) {
  const state = { item: propFixture(), authorizeCalls: [], findCalls: 0 };
  await page.route("**/__vibesquad/proposals/find*", (route) => {
    const u = new URL(route.request().url());
    if (u.searchParams.get("pending") === "1") {
      state.findCalls++;
      const items = u.searchParams.get("teamId") === "efi" && state.item.authorizationState !== "authorized" ? [state.item] : [];
      return route.fulfill({ json: { ok: true, items } });
    }
    return route.fulfill({ json: { ok: true, ...state.item } });
  });
  await page.route("**/__vibesquad/proposals/authorize", (route) => {
    const body = route.request().postDataJSON();
    state.authorizeCalls.push(body);
    state.item.authorizationState = "authorized"; state.item.proposal.buildAuthorization = { revision: body.revision };
    return route.fulfill({ json: { ok: true } });
  });
  return state;
}

// Nothing in the scrolling body may start above the bottom edge of the top bar.
const belowBar = (page) => page.evaluate(() => {
  const bar = document.querySelector(".phone-bar").getBoundingClientRect();
  const body = (document.querySelector(".phone-actions") ?? document.querySelector('[data-testid="boring-decision-desk"]')).getBoundingClientRect();
  return { barBottom: bar.bottom, bodyTop: body.top, noHScroll: document.documentElement.scrollWidth <= window.innerWidth + 1 };
});

test("phone-actions skip guard: browser must be available (a SKIP is not a pass)", () => {
  if (unavailable && process.env.VS_ALLOW_E2E_SKIP !== "1") assert.fail(`browser e2e unavailable: ${unavailable}`);
});

for (const cfg of [
  { theme: "dark", width: 360, height: 740 }, { theme: "light", width: 360, height: 740 },
  { theme: "dark", width: 390, height: 844 }, { theme: "light", width: 390, height: 844 },
  { theme: "dark", width: 600, height: 900 }, { theme: "light", width: 600, height: 900 },
]) {
  const tag = `${cfg.theme}-${cfg.width}x${cfg.height}`;
  test(`phone Decide approves a sweep card through the hash-bound route ${tag}`, { timeout: 120_000 }, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const { context, page, live } = await openPhone(cfg.theme, cfg.width, cfg.height, [sweepItem, catchItem]);
    try {
      if (cfg.width === 360) await page.emulateMedia({ reducedMotion: "reduce" });
      const preview = {
        cardId: sweepItem.id, verb: "sweep-apply", project: "VibeSquad", previewHash: H1,
        targets: [{ path: "/managed/VibeSquad/scratch/a-" + "long".repeat(14), kind: "scratch", bytes: 4096, owner: "desk" }, { path: "/managed/VibeSquad/worktrees/b", kind: "worktree", bytes: 1024 }],
        liveRoster: { status: "checked", excluded: 3 },
      };
      await page.route("**/__vibesquad/owner-actions/preview?*", (route) => route.fulfill({ json: { preview } }));
      const runs = [];
      await page.route("**/__vibesquad/owner-actions/run", (route) => {
        runs.push(route.request().postDataJSON());
        live.splice(live.findIndex((i) => i.id === sweepItem.id), 1);
        return route.fulfill({ json: { result: { outcomes: [{ path: preview.targets[0].path, action: "removed", reason: null }, { path: preview.targets[1].path, action: "kept", reason: "live-cwd" }] } } });
      });
      const tab = needsTab(page);
      await tab.waitFor();
      await page.waitForFunction(() => document.querySelector("#shell-v2-phone-tab-needs .shell-v2-decide-count")?.textContent?.trim() === "2");
      assert.equal((await needsBadge(tab).textContent()).trim(), "2");
      await tab.click();
      const card = page.getByTestId(`boring-decision-card-${sweepItem.id}`);
      await card.waitFor();
      await card.getByRole("button", { name: "Review sweep" }).click();
      const approve = card.getByRole("button", { name: "Approve", exact: true });
      await approve.waitFor();
      const m = await belowBar(page);
      assert.ok(m.bodyTop >= m.barBottom - 0.5, `action list starts below the top bar (${m.bodyTop} vs ${m.barBottom})`);
      assert.equal(m.noHScroll, true, "no horizontal overflow");
      const box = await approve.boundingBox();
      assert.ok(box.height >= 44, `approve is a 44px+ touch target (${box.height})`);
      assert.ok(box.x >= 0 && box.x + box.width <= cfg.width, "approve inside the viewport width");
      await page.screenshot({ path: path.join(SHOTS, `review-${tag}.png`) });
      await approve.click();
      const confirm = card.getByRole("button", { name: "Confirm deletion" });
      await confirm.waitFor();
      await confirm.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SHOTS, `confirm-${tag}.png`) });
      const diff = card.getByRole("region", { name: "Review permanent deletion" });
      assert.match(await diff.textContent(), /Before.*2 directories on disk.*After.*permanently deleted/);
      assert.match(await diff.getByRole("list", { name: "Directories to delete" }).textContent(), /worktrees\/b/);
      assert.deepEqual(runs, [], "opening the diff does not write");
      await diff.getByRole("button", { name: "Cancel", exact: true }).press("Escape");
      await diff.waitFor({ state: "hidden" });
      assert.equal(await approve.evaluate((button) => button === document.activeElement), true);
      await approve.press("Enter");
      if (cfg.width === 360) {
        const track = diff.getByTestId("phone-action-slide");
        await track.scrollIntoViewIfNeeded();
        const handle = track.locator(".phone-action-slide-handle");
        const box = await handle.boundingBox();
        assert.ok(box.width >= 44 && box.height >= 44);
        const travel = (await track.boundingBox()).width - box.width - 2;
        const x = Math.round(box.x + box.width / 2);
        const y = Math.round(box.y + box.height / 2);
        const cdp = await context.newCDPSession(page);
        const touch = (type, dx = 0) => cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: type === "touchStart" || type === "touchMove" ? [{ x: x + Math.round(dx), y }] : [],
        });
        await touch("touchStart");
        await touch("touchMove", travel * 0.5);
        await touch("touchEnd");
        await touch("touchStart");
        await touch("touchMove", travel);
        await touch("touchCancel");
        assert.deepEqual(runs, [], "short and canceled gestures do not write");
        await touch("touchStart");
        await touch("touchMove", travel);
        await touch("touchEnd");
      } else {
        await confirm.press("Enter");
      }
      await actionResult(page).first().waitFor();
      assert.deepEqual(runs, [{ cardId: sweepItem.id, verb: "sweep-apply", previewHash: H1 }], "run carries cardId, verb and the previewed hash only");
      assert.match(await actionResult(page).first().textContent(), /1 deleted · 1 kept/);
    } finally { await context.close(); }
  });
}

test("phone Decide approves a catch-up card at 390x844 and a stale hash is not approvable until re-reviewed", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, live } = await openPhone("dark", 390, 844, [catchItem]);
  try {
    const target = { path: "/main/checkout", tip: "aaaaaaaa", targetSha: "bbbbbbbb", recoveryRef: "recovery/x", wip: [] };
    let hash = H1;
    await page.route("**/__vibesquad/owner-actions/preview?*", (route) => route.fulfill({ json: { preview: { cardId: catchItem.id, verb: "catch-up-shared-main", previewHash: hash, targets: [target], blocked: null } } }));
    let runs = 0;
    await page.route("**/__vibesquad/owner-actions/run", (route) => {
      const body = route.request().postDataJSON();
      runs++;
      if (body.previewHash !== H2) { hash = H2; return route.fulfill({ status: 409, json: { code: "OWNER_ACTION_STALE", preview: { cardId: catchItem.id, verb: "catch-up-shared-main", previewHash: H2, targets: [target], blocked: null } } }); }
      live.length = 0;
      return route.fulfill({ json: { result: {} } });
    });
    await needsTab(page).click();
    const card = page.getByTestId(`boring-decision-card-${catchItem.id}`);
    await card.getByRole("button", { name: "Review catch-up" }).click();
    await card.getByRole("button", { name: "Approve", exact: true }).click();
    await card.getByRole("button", { name: "Confirm catch-up" }).click();
    await card.getByText(/main checkout changed/i).waitFor();
    assert.equal(runs, 1);
    await card.getByRole("button", { name: "Approve", exact: true }).click();
    await card.getByRole("button", { name: "Confirm catch-up" }).click();
    await actionResult(page).first().waitFor();
    assert.equal(runs, 2);
    assert.match(await actionResult(page).first().textContent(), /Catch-up (?:finished|result)/);
  } finally { await context.close(); }
});

for (const cfg of [{ theme: "dark", width: 390, height: 844 }, { theme: "light", width: 360, height: 640 }]) {
  test(`phone menus open below the top bar, never over it ${cfg.theme}-${cfg.width}x${cfg.height}`, { timeout: 120_000 }, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const { context, page } = await openPhone(cfg.theme, cfg.width, cfg.height, [sweepItem]);
    try {
      const geom = (sel) => page.evaluate((s) => ({ bar: document.querySelector(".phone-bar").getBoundingClientRect().bottom, menu: document.querySelector(s).getBoundingClientRect() }), sel);
      await page.getByTestId("phone-more").click();
      let g = await geom(".phone-drawer");
      assert.ok(g.menu.top >= g.bar - 0.5, `drawer top ${g.menu.top} >= bar bottom ${g.bar}`);
      assert.ok(g.menu.bottom <= cfg.height, "drawer stays inside the viewport");
      await page.screenshot({ path: path.join(SHOTS, `menu-${cfg.theme}-${cfg.width}x${cfg.height}.png`) });
      await page.getByTestId("phone-more").click();
      await page.getByTestId("phone-squad-pill").click().catch(() => {});
      if (await page.locator(".phone-squad-menu").count()) {
        g = await geom(".phone-squad-menu");
        assert.ok(g.menu.top >= g.bar - 0.5, `squad menu top ${g.menu.top} >= bar bottom ${g.bar}`);
      }
    } finally { await context.close(); }
  });
}

for (const cfg of [{ theme: "dark", width: 390, height: 844 }, { theme: "light", width: 390, height: 844 }]) {
  const tag = `${cfg.theme}-${cfg.width}x${cfg.height}`;
  test(`phone Decide: a proposal alone shows the tab and Apply authorizes the exact revision ${tag}`, { timeout: 120_000 }, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const { context, page } = await openPhone(cfg.theme, cfg.width, cfg.height, [], async (p) => mockProposals(p));
    try {
      const st = page.__proposals;
      const tab = needsTab(page);
      await tab.waitFor({ timeout: 20_000 });
      await page.waitForFunction(() => document.querySelector("#shell-v2-phone-tab-needs .shell-v2-decide-count")?.textContent?.trim() === "1");
      assert.equal((await needsBadge(tab).textContent()).trim(), "1");
      await tab.click();
      await page.getByTestId("decide-mock-proposals-btn").click();
      const card = page.locator('[data-proposal-id="prop-aaaa0001"][data-revision="2"]');
      await card.waitFor();
      const m = await belowBar(page);
      assert.ok(m.bodyTop >= m.barBottom - 0.5, `list starts below the bar (${m.bodyTop} vs ${m.barBottom})`);
      assert.equal(m.noHScroll, true, "no horizontal overflow");
      await page.screenshot({ path: path.join(SHOTS, `proposal-only-${tag}.png`) });
      const apply = card.getByTestId("phone-action-slide");
      assert.ok((await apply.boundingBox()).height >= 44, "Apply is a 44px+ touch target");
      await slideConfirm(page, apply, 1);
      await page.getByTestId("proposal-apply-wait").waitFor();
      await card.getByTestId("proposal-apply-state").filter({ hasText: /Authorized r2|Approved ✓/ }).waitFor({ timeout: 20_000 });
      assert.deepEqual({ ...st.authorizeCalls[0] }, { lane: "main-game", team: "efi", proposalId: "prop-aaaa0001", revision: 2 });
      assert.equal(st.authorizeCalls.length, 1);
      await page.screenshot({ path: path.join(SHOTS, `proposal-authorized-${tag}.png`) });
      assert.equal(await page.getByTestId("phone-actions-empty").count() === 0 || !(await page.getByTestId("phone-actions-empty").isVisible()), true, "authorized card is not an empty state");
    } finally { await context.close(); }
  });
}

test("phone Decide: action cards and a proposal Apply share one list and one badge at 390x844", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await openPhone("dark", 390, 844, [sweepItem, catchItem], async (p) => mockProposals(p));
  try {
    const st = page.__proposals;
    const tab = needsTab(page);
    await tab.waitFor();
    await page.waitForFunction(() => document.querySelector("#shell-v2-phone-tab-needs .shell-v2-decide-count")?.textContent?.trim() === "3");
    await tab.click();
    await page.getByTestId(`boring-decision-card-${sweepItem.id}`).waitFor();
    assert.equal(await page.getByTestId(`decide-mock-q-${catchItem.id}`).count(), 1);
    await page.getByTestId("decide-mock-proposals-btn").click();
    const card = page.locator('[data-proposal-id="prop-aaaa0001"]');
    await card.waitFor();
    assert.equal(await page.getByTestId("phone-actions-empty").count(), 0);
    await page.screenshot({ path: path.join(SHOTS, "proposal-mixed-dark-390x844.png") });
    await slideConfirm(page, card.getByTestId("phone-action-slide"), 1);
    await card.getByTestId("proposal-apply-state").filter({ hasText: /Authorized r2|Approved ✓/ }).waitFor({ timeout: 20_000 });
    assert.equal(st.authorizeCalls.length, 1);
    // Switching tabs away and back keeps the feed (no lost authorized state, badge counts only the two action cards).
    await chatTab(page).click();
    await needsTab(page).click();
    await page.getByTestId(`decide-mock-q-${sweepItem.id}`).waitFor();
    await page.getByTestId(`decide-mock-q-${catchItem.id}`).waitFor();
  } finally { await context.close(); }
});

test("phone Decide approves a review-waiver card at 390x844 through the hash-bound route", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, live } = await openPhone("dark", 390, 844, [waiverItem]);
  try {
    const target = waiverItem.action.args;
    await page.route("**/__vibesquad/owner-actions/preview?*", (route) => route.fulfill({ json: { preview: { cardId: waiverItem.id, verb: "review-waiver", previewHash: H3, targets: [target], reviewerGate: "Tier A reviewer independence", expiresAfterMs: 3600000, existingGrants: [] } } }));
    const runs = [];
    await page.route("**/__vibesquad/owner-actions/run", (route) => {
      runs.push(route.request().postDataJSON());
      live.length = 0;
      return route.fulfill({ json: { result: { grant: { id: "g1", expires: Date.now() + 3600000 } } } });
    });
    await needsTab(page).click();
    const card = page.getByTestId(`boring-decision-card-${waiverItem.id}`);
    await card.getByRole("button", { name: "Review waiver" }).click();
    const approve = card.getByRole("button", { name: "Approve", exact: true });
    await approve.waitFor();
    assert.ok((await approve.boundingBox()).height >= 44, "approve is a 44px+ touch target");
    await approve.click();
    const diff = card.getByRole("region", { name: "Review waiver grant" });
    assert.match(await diff.textContent(), /Before.*Cross-family review required.*After.*desk-phone-actions.*1 use.*expires 1 hour/);
    await diff.getByRole("button", { name: "Confirm waiver" }).press("Enter");
    await actionResult(page).first().waitFor();
    assert.deepEqual(runs, [{ cardId: waiverItem.id, verb: "review-waiver", previewHash: H3 }]);
  } finally { await context.close(); }
});

test("phone Decide stays reachable with Retry when the proposal feed fails and nothing else is pending at 390x844", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await openPhone("dark", 390, 844, [], async (p) => {
    const state = { fail: true, finds: 0 };
    await p.route("**/__vibesquad/proposals/find*", (route) => {
      const u = new URL(route.request().url());
      if (u.searchParams.get("pending") !== "1") return route.fulfill({ json: { ok: true } });
      state.finds++;
      if (state.fail) return route.fulfill({ status: 500, json: { ok: false, error: "boom" } });
      return route.fulfill({ json: { ok: true, items: [] } });
    });
    return state;
  });
  try {
    const st = page.__proposals;
    const tab = needsTab(page);
    await tab.waitFor({ timeout: 20_000 });
    await tab.click();
    await page.getByTestId("decide-mock-proposals-btn").click();
    const retry = page.getByTestId("boring-proposals-waiting-refresh");
    await retry.waitFor();
    assert.equal((await retry.textContent()).trim(), "Retry proposals");
    await page.getByTestId("boring-proposals-waiting-error").first().waitFor();
    const before = st.finds;
    st.fail = false;
    await retry.click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="boring-proposals-waiting-error"]'));
    assert.ok(st.finds > before, "Retry refetched the feed");
  } finally { await context.close(); }
});

test("phone confirms the last revoke, then Close hides the waiver panel and waiver-only Decide tab (classic), and detaches panel (v2)", async t => {
  if (unavailable) return t.skip(unavailable);
  for (const shell of ["v2", "classic"]) {
    let grants = [{ id: "grant", team: "efi", lane: "desk", branch: "desk", expires: Date.now() + 7200000 }];
    const { context, page } = await openPhone("dark", 390, 844, [], async page => {
      await page.addInitScript(() => localStorage.setItem("vs.firstRunDone", "1"));
      await page.route("**/api/teams", route => route.fulfill({ json: { revision: "fixture", teams: [
        { id: "efi", name: "EFI", lanes: [{ id: "desk", name: "Desk" }] },
      ] } }));
      await page.route("**/__vibesquad/proposals/find*", route => route.fulfill({ json: { ok: true, items: [] } }));
      await page.route("**/__vibesquad/runner/review-waiver", route => {
        if (route.request().method() === "DELETE") grants = [];
        return route.fulfill({ json: { grants } });
      });
    }, { demo: false, shell });
    try {
      page.setDefaultTimeout(6000);
      const tab = shell === "v2" ? needsTab(page) : page.getByTestId("phone-tab-decide");
      await tab.click();
      if (shell === "v2") {
        const fold = page.getByTestId("decide-more-fold");
        if ((await fold.getAttribute("open")) === null) await fold.locator(":scope > summary").click();
      }
      const panel = page.locator(".boring-waiver-panel");
      await panel.getByRole("button", { name: /^Revoke waiver/ }).click();
      await panel.getByText("Confirm revoke").click();
      if (shell === "classic") {
        // idea-2830: the last revoke is confirmed and keeps focus until the owner closes it.
        await panel.getByRole("status").filter({ hasText: "Waiver revoked." }).waitFor();
        assert.equal(await panel.locator("summary").evaluate((el) => el === document.activeElement), true);
        assert.equal(await tab.count(), 1);
        await panel.getByRole("button", { name: "Close", exact: true }).click();
        await panel.waitFor({ state: "detached" });
        await tab.waitFor({ state: "detached" });
        // Close removed the focused button: focus lands on the selected phone tab, not BODY.
        await page.waitForFunction(() => document.activeElement?.matches('[role="tab"][aria-selected="true"]'));
      } else {
        await panel.locator("summary").filter({ hasText: /Standing waivers · 0 active/ }).waitFor();
        assert.equal(await panel.locator(".boring-waiver-grants li").count(), 0);
        assert.equal(await needsBadge(tab).count(), 0);
      }
      assert.equal(grants.length, 0);
    } finally { await context.close(); }
  }
});

for (const cfg of [
  { theme: "dark", width: 360, height: 640 },
  { theme: "light", width: 360, height: 640 },
  { theme: "dark", width: 390, height: 844 },
  { theme: "light", width: 390, height: 844 },
]) {
  const tag = `${cfg.theme}-${cfg.width}x${cfg.height}`;
  test(`phone Decide waiver grant shows one receipt fully inside the visible pane ${tag}`, { timeout: 120_000 }, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const keepShots = Boolean(process.env.VS_TEST_AND624_SHOTS);
    const outDir = process.env.VS_TEST_AND624_SHOTS || SHOTS;
    const filler = Array.from({ length: 4 }, (_, i) => ({
      id: `ny-0000000000000000091${i}`,
      kind: "yesno",
      source: "log",
      ask: `Earlier question ${i + 1}: keep the fixture queue tall enough to scroll the waiver card below the top edge?`,
      decides: "Ensures the waiver receipt test starts with the focus pane scrolled down.",
      lean: "Yes",
      alts: ["No"],
      squad: "vibesquad",
      lane: "desk",
      ts: Date.now() - (i + 1) * 60_000,
    }));
    const { context, page, live } = await openPhone(cfg.theme, cfg.width, cfg.height, [...filler, waiverItem], async (p) => {
      await p.addInitScript(() => localStorage.setItem("vs.firstRunDone", "1"));
      await p.route("**/api/teams*", (route) => route.fulfill({ json: { revision: "fixture", teams: [
        { id: "vibesquad", name: "VibeSquad", lanes: [{ id: "desk", name: "Desk" }] },
      ] } }));
      await p.route("**/__vibesquad/proposals/find*", (route) => route.fulfill({ json: { ok: true, items: [] } }));
      await p.route("**/__vibesquad/runner/review-waiver", (route) => route.fulfill({ json: { grants: [] } }));
    }, { demo: false, shell: "v2" });
    try {
      const target = waiverItem.action.args;
      await page.route("**/__vibesquad/owner-actions/preview?*", (route) => route.fulfill({ json: { preview: { cardId: waiverItem.id, verb: "review-waiver", previewHash: H3, targets: [target], reviewerGate: "Tier A reviewer independence", expiresAfterMs: 3600000, existingGrants: [] } } }));
      await page.route("**/__vibesquad/owner-actions/run", (route) => {
        live.splice(live.findIndex((i) => i.id === waiverItem.id), 1);
        return route.fulfill({ json: { result: { grant: { id: "g1", expires: Date.now() + 3600000 } } } });
      });
      await needsTab(page).click();
      // Select the waiver card directly (expand the phone 3-row queue cap first) and open the More fold so any duplicate ReviewWaivers receipt would also be visible.
      const moreQ = page.getByTestId("decide-mock-q-more");
      if (await moreQ.count() > 0 && await moreQ.isVisible()) {
        await moreQ.click();
      }
      const qBtn = page.getByTestId(`decide-mock-q-${waiverItem.id}`);
      await qBtn.scrollIntoViewIfNeeded();
      await qBtn.click();
      const fold = page.getByTestId("decide-more-fold");
      await fold.scrollIntoViewIfNeeded();
      if ((await fold.getAttribute("open")) === null) await fold.locator(":scope > summary").click();

      const card = page.getByTestId(`boring-decision-card-${waiverItem.id}`);
      await card.getByRole("button", { name: "Review waiver" }).scrollIntoViewIfNeeded();
      await card.getByRole("button", { name: "Review waiver" }).click();
      const approve = card.getByRole("button", { name: "Approve", exact: true });
      await approve.scrollIntoViewIfNeeded();
      await approve.click();
      const diff = card.getByRole("region", { name: "Review waiver grant" });
      const confirmBtn = diff.getByRole("button", { name: "Confirm waiver" });
      await confirmBtn.scrollIntoViewIfNeeded();
      // Push the focus pane down so the top-of-pane WaiverResultCard starts above the scrollport unless scrolled back up.
      await page.evaluate(() => {
        const pane = document.querySelector('[data-testid="decide-mock-focus"]');
        if (pane) pane.scrollTop = Math.max(pane.scrollTop, 300);
      });
      await confirmBtn.press("Enter");
      const receipt = page.getByTestId("waiver-result");
      await receipt.waitFor();
      await page.waitForTimeout(150);

      // Exactly one receipt in DOM and visible (never duplicated in ReviewWaivers).
      const receiptCounts = await page.evaluate(() => {
        const matches = [...document.querySelectorAll("strong, h3")].filter((el) => /^(Waiver granted|Review skip allowed)$/.test(el.textContent?.trim() ?? ""));
        const visible = matches.filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
        });
        return { total: matches.length, visible: visible.length };
      });
      assert.deepEqual(receiptCounts, { total: 1, visible: 1 }, `expected exactly one waiver receipt (${JSON.stringify(receiptCounts)})`);

      const geom = await page.evaluate(() => {
        const r = document.querySelector('[data-testid="waiver-result"]').getBoundingClientRect();
        const pane = document.querySelector('[data-testid="decide-mock-focus"]').getBoundingClientRect();
        const bar = document.querySelector(".phone-bar").getBoundingClientRect();
        const tabs = document.querySelector('[role="tablist"]')?.getBoundingClientRect();
        const headingFocused = document.activeElement?.closest('[data-testid="waiver-result"]') !== null;
        return {
          receipt: { top: r.top, bottom: r.bottom, left: r.left, right: r.right },
          pane: { top: pane.top, bottom: pane.bottom, left: pane.left, right: pane.right },
          barBottom: bar.bottom,
          tabsTop: tabs ? tabs.top : window.innerHeight,
          vh: window.innerHeight,
          headingFocused,
        };
      });
      assert.ok(geom.receipt.top >= geom.pane.top + 4, `receipt top ${geom.receipt.top} must clear pane top ${geom.pane.top} so rounded border is unclipped`);
      assert.ok(geom.receipt.bottom <= geom.pane.bottom + 1, `receipt bottom ${geom.receipt.bottom} must be inside pane bottom ${geom.pane.bottom}`);
      assert.ok(geom.receipt.top >= geom.barBottom - 1, `receipt top ${geom.receipt.top} must be below bar bottom ${geom.barBottom}`);
      assert.ok(geom.receipt.bottom <= geom.tabsTop + 1, `receipt bottom ${geom.receipt.bottom} must be above tabs top ${geom.tabsTop}`);
      assert.equal(geom.headingFocused, true, "focus should move to the waiver receipt heading");

      if (keepShots) {
        mkdirSync(outDir, { recursive: true });
        await page.screenshot({ path: path.join(outDir, `waiver-receipt-${tag}.png`) });
      }
    } finally { await context.close(); }
  });
}

// idea-4032: a 110-char branch name (no spaces) must wrap inside the 390px waiver preview and receipt, never widen the page.
test("phone Decide waiver preview and receipt wrap a 110-character branch name at 390x844", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const longBranch = `solid-w44-${"very-long-branch-segment-".repeat(4)}end`.slice(0, 110);
  assert.equal(longBranch.length, 110);
  const item = { ...waiverItem, id: "ny-00000000000000000904", ask: `Skip review for ${longBranch}`, action: { verb: "review-waiver", args: { ...waiverItem.action.args, branch: longBranch } } };
  const { context, page, live } = await openPhone("dark", 390, 844, [item], async (p) => {
    await p.addInitScript(() => localStorage.setItem("vs.firstRunDone", "1"));
    await p.route("**/api/teams*", (route) => route.fulfill({ json: { revision: "fixture", teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "desk", name: "Desk" }] }] } }));
    await p.route("**/__vibesquad/proposals/find*", (route) => route.fulfill({ json: { ok: true, items: [] } }));
    await p.route("**/__vibesquad/runner/review-waiver", (route) => route.fulfill({ json: { grants: [] } }));
  }, { demo: false, shell: "v2" });
  try {
    const target = item.action.args;
    await page.route("**/__vibesquad/owner-actions/preview?*", (route) => route.fulfill({ json: { preview: { cardId: item.id, verb: "review-waiver", previewHash: H3, targets: [target], reviewerGate: "Tier A reviewer independence", expiresAfterMs: 3600000, existingGrants: [] } } }));
    await page.route("**/__vibesquad/owner-actions/run", (route) => {
      live.splice(0, live.length);
      return route.fulfill({ json: { result: { grant: { id: "g1", expires: Date.now() + 3600000 } } } });
    });
    await needsTab(page).click();
    const qBtn = page.getByTestId(`decide-mock-q-${item.id}`);
    if (await qBtn.count()) await qBtn.click();
    const fold = page.getByTestId("decide-more-fold");
    if (await fold.count() && (await fold.getAttribute("open")) === null) await fold.locator(":scope > summary").click();
    const card = page.getByTestId(`boring-decision-card-${item.id}`);
    const widths = () => page.evaluate(() => ({ doc: document.documentElement.scrollWidth, vw: window.innerWidth, wide: [...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 1 && e.getBoundingClientRect().width > 0).slice(0, 5).map((e) => `${e.tagName}.${e.className}`) }));
    await card.getByRole("button", { name: "Review waiver" }).waitFor();
    const initial = await widths();
    assert.ok(initial.doc <= 390, `card scrollWidth ${initial.doc} must be <= 390 (${JSON.stringify(initial.wide)})`);
    await card.getByRole("button", { name: "Review waiver" }).click();
    await card.getByRole("button", { name: "Approve", exact: true }).click();
    const diff = card.getByRole("region", { name: "Review waiver grant" });
    await diff.getByRole("button", { name: "Confirm waiver" }).waitFor();
    const preview = await widths();
    if (process.env.VS_TEST_POLISH_SHOTS) await page.screenshot({ path: path.join(process.env.VS_TEST_POLISH_SHOTS, "waiver-preview-390.png") });
    assert.ok(preview.doc <= 390, `preview scrollWidth ${preview.doc} must be <= 390 (${JSON.stringify(preview.wide)})`);
    await diff.getByRole("button", { name: "Confirm waiver" }).press("Enter");
    await page.getByTestId("waiver-result").waitFor();
    const receipt = await widths();
    if (process.env.VS_TEST_POLISH_SHOTS) await page.screenshot({ path: path.join(process.env.VS_TEST_POLISH_SHOTS, "waiver-receipt-390.png") });
    assert.ok(receipt.doc <= 390, `receipt scrollWidth ${receipt.doc} must be <= 390 (${JSON.stringify(receipt.wide)})`);
  } finally { await context.close(); }
});

test("phone Standing waivers list wraps a 110-character branch name at 390x844 (idea-4032)", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const longBranch = `solid-w44-${"very-long-branch-segment-".repeat(4)}end`.slice(0, 110);
  for (const shell of ["v2", "classic"]) {
    const grants = [{ id: "grant", team: "efi", lane: "desk", branch: longBranch, reason: "x".repeat(110), expires: Date.now() + 7200000 }];
    const { context, page } = await openPhone("dark", 390, 844, [], async (p) => {
      await p.addInitScript(() => localStorage.setItem("vs.firstRunDone", "1"));
      await p.route("**/api/teams", (route) => route.fulfill({ json: { revision: "fixture", teams: [{ id: "efi", name: "EFI", lanes: [{ id: "desk", name: "Desk" }] }] } }));
      await p.route("**/__vibesquad/proposals/find*", (route) => route.fulfill({ json: { ok: true, items: [] } }));
      await p.route("**/__vibesquad/runner/review-waiver", (route) => route.fulfill({ json: { grants } }));
    }, { demo: false, shell });
    try {
      page.setDefaultTimeout(6000);
      await (shell === "v2" ? needsTab(page) : page.getByTestId("phone-tab-decide")).click();
      if (shell === "v2") {
        const fold = page.getByTestId("decide-more-fold");
        if ((await fold.getAttribute("open")) === null) await fold.locator(":scope > summary").click();
      }
      const panel = page.locator(".boring-waiver-panel");
      await panel.getByRole("button", { name: /^Revoke waiver/ }).waitFor();
      const w = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, wide: [...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 1 && e.getBoundingClientRect().width > 0).slice(0, 5).map((e) => `${e.tagName}.${e.className}`) }));
      if (process.env.VS_TEST_POLISH_SHOTS) await page.screenshot({ path: path.join(process.env.VS_TEST_POLISH_SHOTS, `waiver-grants-${shell}-390.png`) });
      assert.ok(w.doc <= 390, `${shell}: scrollWidth ${w.doc} must be <= 390 (${JSON.stringify(w.wide)})`);
    } finally { await context.close(); }
  }
});

// idea-4031: an unbroken 110-char branch name (no hyphens/spaces) must wrap inside the 390px pane in BOTH fun (styles.css)
// and boring vibes; overflow-wrap: break-word lets an implicit CSS grid track grow to the token's min-content width.
for (const cfg of [
  { shell: "classic", vibe: "fun" },
  { shell: "classic", vibe: "boring" },
  { shell: "v2", vibe: "boring" },
]) {
  test(`phone Decide waiver card, preview, and receipt wrap an unbroken 110-char branch at 390x844 (${cfg.shell}/${cfg.vibe}, idea-4031)`, { timeout: 120_000 }, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const longBranch = `solidw143_${"a".repeat(100)}`;
    assert.equal(longBranch.length, 110);
    const item = {
      ...waiverItem,
      id: "ny-00000000000000004031",
      ask: `Skip review for ${longBranch}`,
      action: { verb: "review-waiver", args: { ...waiverItem.action.args, branch: longBranch, reason: "r".repeat(110) } },
    };
    const { context, page, live } = await openPhone("dark", 390, 844, [item], async (p) => {
      await p.addInitScript(() => localStorage.setItem("vs.firstRunDone", "1"));
      await p.route("**/api/teams*", (route) => route.fulfill({ json: { revision: "fixture", teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "desk", name: "Desk" }] }] } }));
      await p.route("**/__vibesquad/proposals/find*", (route) => route.fulfill({ json: { ok: true, items: [] } }));
      await p.route("**/__vibesquad/runner/review-waiver", (route) => route.fulfill({ json: { grants: [] } }));
    }, { demo: false, shell: cfg.shell, vibe: cfg.vibe });
    try {
      page.setDefaultTimeout(8000);
      const target = item.action.args;
      await page.route("**/__vibesquad/owner-actions/preview?*", (route) => route.fulfill({ json: { preview: { cardId: item.id, verb: "review-waiver", previewHash: H3, targets: [target], reviewerGate: "Tier A reviewer independence", expiresAfterMs: 3600000, existingGrants: [] } } }));
      await page.route("**/__vibesquad/owner-actions/run", (route) => {
        live.splice(0, live.length);
        return route.fulfill({ json: { result: { grant: { id: "g1", expires: Date.now() + 3600000 } } } });
      });
      await (cfg.shell === "v2" ? needsTab(page) : page.getByTestId("phone-tab-decide")).click();
      if (cfg.shell === "v2") {
        const qBtn = page.getByTestId(`decide-mock-q-${item.id}`);
        if (await qBtn.count()) await qBtn.click();
        const fold = page.getByTestId("decide-more-fold");
        if (await fold.count() && (await fold.getAttribute("open")) === null) await fold.locator(":scope > summary").click();
      }
      const checkOverflow = (stage) => page.evaluate((s) => {
        const pane = document.querySelector(".phone-actions") ?? document.querySelector('[data-testid="decide-mock-focus"]');
        const targets = [
          ["doc", document.documentElement],
          ["pane", pane],
          ["card", document.querySelector('[data-testid="boring-decision-card-ny-00000000000000004031"]')],
          ["receipt", document.querySelector('[data-testid="phone-action-result"], [data-testid="waiver-result"]')],
          ["confirm", document.querySelector(".boring-owner-confirm")],
          ["facts", document.querySelector(".boring-waiver-facts")],
        ];
        const problems = [];
        for (const [name, el] of targets) {
          if (!el) continue;
          if (el.scrollWidth > el.clientWidth + 1) problems.push(`${name}: scrollWidth=${el.scrollWidth} clientWidth=${el.clientWidth}`);
        }
        return { stage: s, vibe: document.documentElement.dataset.vibe, problems };
      }, stage);
      const card = page.getByTestId(`boring-decision-card-${item.id}`);
      await card.getByRole("button", { name: "Review waiver" }).waitFor();
      const initial = await checkOverflow("initial");
      assert.equal(initial.vibe, cfg.vibe);
      assert.deepEqual(initial.problems, [], `${cfg.shell}/${cfg.vibe} initial overflow`);
      await card.getByRole("button", { name: "Review waiver" }).click();
      await card.getByRole("button", { name: "Approve", exact: true }).click();
      const confirmBtn = card.getByRole("button", { name: "Confirm waiver" });
      await confirmBtn.waitFor();
      const preview = await checkOverflow("preview");
      assert.deepEqual(preview.problems, [], `${cfg.shell}/${cfg.vibe} preview overflow`);
      await confirmBtn.press("Enter");
      const receiptLoc = page.locator('[data-testid="phone-action-result"], [data-testid="waiver-result"]').first();
      await receiptLoc.waitFor();
      const receipt = await checkOverflow("receipt");
      assert.deepEqual(receipt.problems, [], `${cfg.shell}/${cfg.vibe} receipt overflow`);
      // Verify normal words stay intact on single lines rather than splitting mid-word.
      const normalWords = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="phone-action-result"] strong, [data-testid="waiver-result"] h3');
        if (!el || !el.firstChild) return null;
        const text = el.firstChild.textContent ?? "";
        const check = (word) => {
          const idx = text.indexOf(word);
          if (idx < 0) return null;
          const r = document.createRange();
          r.setStart(el.firstChild, idx);
          r.setEnd(el.firstChild, idx + word.length);
          return r.getClientRects().length;
        };
        return { waiver: check("Waiver"), granted: check("granted"), wordBreak: getComputedStyle(el).wordBreak };
      });
      assert.equal(normalWords.waiver, 1, "word 'Waiver' must not break mid-word");
      assert.equal(normalWords.granted, 1, "word 'granted' must not break mid-word");
      assert.equal(normalWords.wordBreak, "normal");
    } finally { await context.close(); }
  });
}
