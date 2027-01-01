// @desk A4 (docs/PLAN_DESK_ONE_TAP_APPLY.md): Decide "Proposals waiting for you" on fixtures only.
// Non-hub lane (efi / main-game), 8s Undo, stale revision refused with a diff, project tab filter, 3 viewports.
// Note: at <=600px the app swaps in the Phone cockpit (src/PhoneCockpit.tsx), which has no Decide desk, so the narrowest Decide width is 601px.
// A Playwright/browser SKIP is not a pass: when the browser is unavailable this test FAILS unless VS_ALLOW_E2E_SKIP=1.
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT, ensureDist, findBrowser, resolvePlaywright, browserSkipReason, withStepTimeout, closeBrowser, closeServer } from "../scripts/ui-overlap/env.mjs";

const SHOTS = process.env.A4_SHOTS_DIR || path.join(os.homedir(), ".cache", "vs-test-tmp", "desk-apply-a4", "shots");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
let pw, exe, server, baseUrl, browser, unavailable, state;
const promise = (units) => ({ kind: "deliver", direction: "Ship the fixture", spendingLimit: { maxUnits: units, maxUsd: 600, maxTokens: 2e6 } });
const prop = (id, lane, over = {}) => ({ laneId: lane, authorizationState: "none", proposal: { id, title: `Fixture ${id}`, summary: "S", status: "open", revision: 2, promise: promise(11), ...over } });

function reset() {
  state = {
    authorizeCalls: [],
    // Squad -> proposals. efi lane main-game is a non-hub lane.
    proposals: {
      efi: [prop("prop-aaaa0001", "main-game"), prop("prop-aaaa0002", "ui-lab"), prop("prop-aaaa0003", "main-game", { promise: undefined }), prop("prop-aaaa0004", "main-game", { status: "rejected" })],
      site: [prop("prop-bbbb0001", "site-polish")],
      vibesquad: [],
    },
  };
}
const pending = (team) => (state.proposals[team] ?? []).filter((i) => i.proposal.status === "open" && i.proposal.promise && i.authorizationState !== "authorized");
const json = (res, code, body) => { res.statusCode = code; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };

before(async () => {
  pw = resolvePlaywright({ npx: false });
  exe = findBrowser();
  const why = browserSkipReason({ pw, exe });
  if (why) { unavailable = why; return; }
  await withStepTimeout("ensureDist", () => ensureDist(), 330_000);
  mkdirSync(SHOTS, { recursive: true });
  reset();
  const dist = path.join(REPO_ROOT, "dist");
  server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = decodeURIComponent(u.pathname);
    if (p === "/__vibesquad/decisions") return json(res, 200, { ok: true, items: [], count: 0, agentsOk: true, generatedAt: new Date().toISOString() });
    if (p === "/__vibesquad/log") return json(res, 200, []);
    if (p === "/api/teams" && state.asleepSite) {
      const lanes = (id) => [{ id, name: "Hub", hub: true }, { id: `${id}-l`, name: "Lane", code: "lan" }];
      const t = (id, name, extra = {}) => ({ id, name, color: "#58a6ff", paths: [], lanes: lanes(id), ...extra });
      return json(res, 200, { teams: [t("vibesquad", "VibeSquad"), t("efi", "Main Game Project"), t("site", "Site", { folder: "Backlog" })], folders: [{ name: "Backlog", asleep: true }], revision: "a4-asleep" });
    }
    if (p === "/__vibesquad/proposals/find") {
      const team = u.searchParams.get("teamId"), id = u.searchParams.get("proposalId");
      if (u.searchParams.get("pending") === "1") {
        if (state.failPending) return json(res, 500, { ok: false, error: "fixture proposals down" });
        const items = pending(team);
        if (state.delayMs) return void setTimeout(() => json(res, 200, { ok: true, items }), state.delayMs);
        return json(res, 200, { ok: true, items });
      }
      const hit = (state.proposals[team] ?? []).find((i) => i.proposal.id === id);
      return hit ? json(res, 200, { ok: true, ...hit }) : json(res, 404, { ok: false, error: "not found" });
    }
    if (p === "/__vibesquad/proposals/authorize" && req.method === "POST") {
      let raw = ""; req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        const body = JSON.parse(raw || "{}");
        state.authorizeCalls.push(body);
        const hit = Object.values(state.proposals).flat().find((i) => i.proposal.id === body.proposalId);
        if (!hit) return json(res, 404, { ok: false, error: "unknown proposal" });
        if (hit.proposal.revision !== body.revision) return json(res, 409, { ok: false, error: `Revision changed: r${body.revision} is now r${hit.proposal.revision}` });
        hit.authorizationState = "authorized"; hit.proposal.buildAuthorization = { revision: body.revision };
        json(res, 200, { ok: true });
      });
      return;
    }
    const fp = path.join(dist, p === "/" ? "index.html" : p);
    if (!existsSync(fp) || statSync(fp).isDirectory()) { res.statusCode = 404; res.end("nf"); return; }
    res.setHeader("content-type", MIME[path.extname(fp).toLowerCase()] ?? "application/octet-stream");
    createReadStream(fp).on("error", () => { res.statusCode = 404; res.end(); }).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await withStepTimeout("chromium.launch", () => pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"], timeout: 45_000 }), 47_000);
});
after(async () => { await Promise.all([closeBrowser(browser, { force: true }), closeServer(server)]); });

async function open(viewport, query = "", { waitProposals = true, skin = "off", theme } = {}) {
  const context = await browser.newContext({ viewport });
  await context.addInitScript(`try{ localStorage.setItem("vs.skin", "${skin}"); localStorage.setItem("vs.vibePicked","1"); ${theme ? `localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "${theme}" }));` : ""} }catch{}`);
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  await page.goto(`${baseUrl}/?demo=&view=decisions${query}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("boring-decision-desk").waitFor({ timeout: 20_000 });
  if (waitProposals) await page.getByTestId("boring-proposals-waiting").waitFor({ timeout: 20_000 });
  return { context, page };
}
const count = async (page) => ({
  header: Number(await page.getByTestId("boring-proposals-waiting-count").textContent()),
  rows: await page.getByTestId("boring-proposals-waiting-row").count(),
  groups: (await page.locator('[data-testid^="boring-proposals-waiting-group-count-"]').allTextContents()).map(Number),
});

test("A4 skip guard: browser must be available (a SKIP is not a pass)", (t) => {
  if (unavailable && process.env.VS_ALLOW_E2E_SKIP !== "1") assert.fail(`browser e2e unavailable: ${unavailable}`);
  if (unavailable) t.skip(unavailable);
});

for (const vp of [{ name: "1440x900", width: 1440, height: 900 }, { name: "1280x720", width: 1280, height: 720 }, { name: "narrow-601", width: 601, height: 844 }]) {
  test(`A4 Decide proposals section renders ${vp.name}, no overflow, header count == rows`, { timeout: 120_000 }, async (t) => {
    if (unavailable) return t.skip(unavailable);
    reset();
    const { context, page } = await open(vp);
    try {
      const c = await count(page);
      // Only open + promised + unauthorized rows: 2 efi + 1 site (no-promise and rejected are excluded).
      assert.equal(c.rows, 3);
      assert.equal(c.header, c.rows, "header count equals rows");
      assert.equal(c.groups.reduce((a, b) => a + b, 0), c.rows, "per-squad counts sum to the header");
      assert.ok(await page.locator('[data-proposal-id="prop-aaaa0001"][data-revision="2"]').first().isVisible());
      assert.match(await page.locator('[data-testid="proposal-apply-btn"]').first().textContent(), /^Apply · prop-/);
      assert.equal(await page.locator("body").evaluate((b) => b.scrollWidth <= window.innerWidth + 1), true, "no horizontal overflow");
      await page.screenshot({ path: path.join(SHOTS, `decide-${vp.name}.png`) });
    } finally { await context.close(); }
  });
}

test("A4 project tab filter keeps header, group and tab counts consistent", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  reset();
  const { context, page } = await open({ width: 1440, height: 900 });
  try {
    await page.getByTestId("boring-decision-preset-all").click();
    assert.deepEqual((await count(page)).rows, 3);
    const pill = page.getByTestId("boring-decision-pill-efi");
    await pill.click();  // hide efi
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="boring-proposals-waiting-row"]').length === 1);
    const c = await count(page);
    assert.equal(c.header, 1); assert.equal(c.rows, 1);
    assert.match(await page.getByTestId("boring-proposals-waiting-hidden").textContent(), /^2 more/);
    await pill.click();  // back
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="boring-proposals-waiting-row"]').length === 3);
    const back = await count(page);
    assert.equal(back.header, back.rows);
    assert.equal(await page.locator('[data-testid="boring-proposals-waiting-hidden"]').count(), 0);
    // Not now removes one row and the header follows.
    await page.getByTestId("proposal-apply-notnow").first().click();
    assert.equal((await count(page)).header, 2);
    assert.equal((await count(page)).rows, 2);
  } finally { await context.close(); }
});

test("A4 non-hub lane: Undo within 8s sends nothing, then Apply authorizes the exact revision", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  reset();
  const { context, page } = await open({ width: 1440, height: 900 });
  try {
    const card = page.locator('[data-proposal-id="prop-aaaa0001"]');
    await card.getByTestId("proposal-apply-btn").click();
    await card.getByTestId("proposal-apply-wait").waitFor();
    assert.match(await card.getByTestId("proposal-apply-wait").textContent(), /prop-aaaa0001 r2/);
    await card.getByTestId("proposal-apply-undo").click();
    await page.waitForTimeout(9000);
    assert.deepEqual(state.authorizeCalls, [], "Undo inside the window sends nothing");
    await card.getByTestId("proposal-apply-btn").click();
    await card.getByTestId("proposal-apply-state").filter({ hasText: "Authorized r2" }).waitFor({ timeout: 20_000 });
    assert.equal(state.authorizeCalls.length, 1);
    assert.deepEqual({ ...state.authorizeCalls[0] }, { lane: "main-game", team: "efi", proposalId: "prop-aaaa0001", revision: 2 });
    // The authorized row stays visible until a manual refresh, but no longer counts as waiting.
    const c = await count(page);
    assert.equal(c.rows, 2); assert.equal(c.header, 2);
    assert.equal(await page.getByTestId("boring-proposals-authorized-row").count(), 1);
    await page.getByTestId("boring-proposals-waiting-refresh").click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="boring-proposals-waiting-row"]').length === 2);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="boring-proposals-authorized-row"]').length === 0);
    const after = await count(page);
    assert.equal(after.header, 2);
  } finally { await context.close(); }
});

test("A4 stale revision: authorize is refused, card shows the diff and never applies silently", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  reset();
  const { context, page } = await open({ width: 1440, height: 900 });
  try {
    const card = page.locator('[data-proposal-id="prop-aaaa0002"]');
    await card.getByTestId("proposal-apply-btn").click();
    await card.getByTestId("proposal-apply-wait").waitFor();
    // The lane edits the promise while the owner is inside the 8s window: r2 -> r3.
    const hit = state.proposals.efi.find((i) => i.proposal.id === "prop-aaaa0002");
    hit.proposal.revision = 3; hit.proposal.title = "Fixture prop-aaaa0002 (edited)"; hit.proposal.promise = promise(40);
    const diff = page.locator('[data-proposal-id="prop-aaaa0002"] [data-testid="proposal-apply-diff"]');
    await diff.waitFor({ timeout: 25_000 });
    assert.match(await diff.textContent(), /Changed to r3, review again \(you saw r2\)/);
    assert.equal(state.authorizeCalls.length, 1);
    assert.equal(state.authorizeCalls[0].revision, 2, "the bound revision is the one the owner reviewed");
    assert.equal(hit.authorizationState, "none", "nothing was authorized");
    assert.equal(await page.locator('[data-proposal-id="prop-aaaa0002"] [data-testid="proposal-apply-btn"]').count(), 0, "no Apply until reviewed");
    await page.screenshot({ path: path.join(SHOTS, "decide-stale-1440x900.png") });
    await page.locator('[data-proposal-id="prop-aaaa0002"]').getByTestId("proposal-apply-review").click();
    await page.locator('[data-proposal-id="prop-aaaa0002"]').getByTestId("proposal-apply-btn").waitFor();
    assert.equal(state.authorizeCalls.length, 1, "review sends nothing");
  } finally { await context.close(); }
});

const pillCount = async (page, id) => Number(await page.getByTestId(`boring-decision-pill-${id}`).locator(".boring-decision-pill-count").textContent());

test("A4 fix1: asleep project whose only work is a proposal gets a pill, All reveals it, counts agree", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  reset(); state.asleepSite = true; state.proposals.efi = [];
  const { context, page } = await open({ width: 1440, height: 900 });
  try {
    const pill = page.getByTestId("boring-decision-pill-site");
    await pill.waitFor();
    assert.equal(await pill.getAttribute("data-asleep"), "true", "Site pill sits in the Asleep group");
    assert.equal(await pillCount(page, "site"), 1, "pill counts its waiting proposal");
    assert.equal((await count(page)).rows, 0, "asleep project hidden by default");
    assert.match(await page.getByTestId("boring-proposals-waiting-hidden").textContent(), /^1 more/);
    await page.getByTestId("boring-decision-preset-all").click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="boring-proposals-waiting-row"]').length === 1);
    const c = await count(page);
    assert.deepEqual([c.header, c.rows, c.groups], [1, 1, [1]]);
    assert.equal(await pillCount(page, "site"), 1);
    await page.screenshot({ path: path.join(SHOTS, "fix1-asleep-all-1440x900.png") });
  } finally { await context.close(); }
});

test("A4 fix2: summary and pills never say all clear while proposals wait", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  reset();
  const { context, page } = await open({ width: 601, height: 844 });
  try {
    await page.getByTestId("boring-decision-preset-all").click();
    const empty = page.getByTestId("boring-decision-empty");
    assert.equal(await empty.textContent(), "3 proposals are waiting below.");
    assert.doesNotMatch(await empty.textContent(), /All clear/);
    assert.doesNotMatch(await empty.textContent(), /Lanes are running/);
    assert.equal(await page.getByTestId("one-decide-count").textContent(), "3 proposals need you");
    assert.equal(await pillCount(page, "efi"), 2);
    assert.equal(await pillCount(page, "site"), 1);
    const c = await count(page);
    assert.equal(c.header, 3);
    assert.equal(await pillCount(page, "efi") + await pillCount(page, "site"), c.header, "pills sum to header");
    await page.getByTestId("boring-decision-pill-efi").click();  // hide efi: empty notice & section follow the tab
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="boring-proposals-waiting-row"]').length === 1);
    assert.equal(await empty.textContent(), "1 proposal is waiting below.");
    assert.match(await page.getByTestId("boring-proposals-waiting-hidden").textContent(), /^2 more/);
    assert.equal(await pillCount(page, "efi"), 2, "hidden project pill still shows its work");
    await page.screenshot({ path: path.join(SHOTS, "fix2-summary-601x844.png") });
    state.proposals.efi = []; state.proposals.site = [];
    await page.getByTestId("boring-proposals-waiting-refresh").click();
    await page.getByTestId("boring-proposals-waiting").waitFor({ state: "detached" });
    if ((await page.getByTestId("decide-waiting-in-chat").count()) > 0) {
      assert.match(await empty.textContent(), /^No open decisions · \d+ waiting in chat below\.$/);
    } else {
      assert.equal(await empty.textContent(), "No open decisions right now. Lanes are running on their own.");
    }
  } finally { await context.close(); }
});

test("A4 fix3: authorized card drops from header, group and pill counts at once; mid-Undo card keeps counting", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  reset();
  const { context, page } = await open({ width: 1440, height: 900 });
  try {
    await page.getByTestId("boring-decision-preset-all").click();
    const card = page.locator('[data-proposal-id="prop-aaaa0001"]');
    await card.getByTestId("proposal-apply-btn").click();
    await card.getByTestId("proposal-apply-wait").waitFor();
    let c = await count(page);
    assert.equal(c.header, 3, "mid-Undo card still counts and stays visible");
    assert.equal(await card.count(), 1);
    await card.getByTestId("proposal-apply-state").filter({ hasText: "Authorized r2" }).waitFor({ timeout: 20_000 });
    await page.waitForFunction(() => document.querySelector('[data-testid="boring-proposals-waiting-count"]')?.textContent === "2");
    c = await count(page);
    assert.equal(c.rows, 2, "waiting heading holds only waiting cards");
    assert.equal(c.header, c.rows, "header equals waiting rows");
    const done = page.getByTestId("boring-proposals-authorized-row");
    assert.equal(await done.count(), 1, "authorized card stays visible in its own group");
    assert.equal(await page.getByTestId("boring-proposals-authorized-count").textContent(), "1");
    assert.match(await page.getByTestId("boring-proposals-authorized-heading").textContent(), /^Just authorized/);
    assert.ok(await done.locator('[data-proposal-id="prop-aaaa0001"]').isVisible());
    assert.equal(await page.locator('[data-testid="boring-proposals-waiting-row"] [data-proposal-id="prop-aaaa0001"]').count(), 0, "not under waiting");
    assert.deepEqual(c.groups.slice().sort(), [1, 1]);
    assert.equal(await page.getByTestId("boring-proposals-waiting-group-count-efi").textContent(), "1");
    assert.equal(await pillCount(page, "efi"), 1);
    assert.equal(await page.getByTestId("boring-decision-empty").textContent(), "2 proposals are waiting below.");
    assert.equal(await page.getByTestId("one-decide-count").textContent(), "2 proposals need you");
    await page.screenshot({ path: path.join(SHOTS, "fix3-authorized-1440x900.png") });
  } finally { await context.close(); }
});

test("A4 R3 M1: filters hiding every pending proposal never show all clear; one tap reveals them", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const [name, vp, light] of [["1440-dark", { width: 1440, height: 900 }, false], ["1280-light", { width: 1280, height: 720 }, true], ["601-dark", { width: 601, height: 844 }, false]]) {
    reset(); state.asleepSite = true; state.proposals.efi = [];
    const { context, page } = await open(vp);
    try {
      if (light) await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      const empty = page.getByTestId("boring-decision-empty");
      await page.getByTestId("boring-decision-pill-site").waitFor();
      await page.waitForFunction(() => /waiting in projects hidden/.test(document.querySelector('[data-testid="boring-decision-empty"]')?.textContent ?? ""));
      let text = await empty.textContent();
      assert.doesNotMatch(text, /All clear|Lanes are running/, `${name}: no all-clear while hidden work exists`);
      assert.equal(text, "1 proposal is waiting in projects hidden by the filter.");
      await page.screenshot({ path: path.join(SHOTS, `r3-m1-hidden-${name}.png`) });
      await page.getByTestId("boring-proposals-waiting-show-hidden").click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="boring-proposals-waiting-row"]').length === 1);
      assert.equal(await empty.textContent(), "1 proposal is waiting below.");
      // Hide every project again (none selected) and confirm the hidden-proposals control restores it.
      await page.getByTestId("boring-decision-pill-site").click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="boring-proposals-waiting-row"]').length === 0);
      assert.doesNotMatch(await empty.textContent(), /All clear|Lanes are running/);
      await page.getByTestId("boring-proposals-waiting-show-hidden").click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="boring-proposals-waiting-row"]').length === 1);
    } finally { await context.close(); }
  }
});

test("A4 R4 M1: delayed first proposals response shows Checking, never all clear, then the result", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const [name, vp, light] of [["1440-dark", { width: 1440, height: 900 }, false], ["601-light", { width: 601, height: 844 }, true]]) {
    reset(); state.asleepSite = true; state.proposals.efi = []; state.delayMs = 1500;
    const { context, page } = await open(vp, "", { waitProposals: false });
    try {
      if (light) await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      const empty = page.getByTestId("boring-decision-empty");
      // Sample the empty notice continuously until it settles: "All clear" / "Lanes are running" must never appear.
      await page.evaluate(() => {
        window.__seen = [];
        const tick = () => { window.__seen.push(document.querySelector('[data-testid="boring-decision-empty"]')?.textContent ?? ""); };
        tick(); window.__seenH = setInterval(tick, 20);
      });
      await page.waitForFunction(() => /Checking for proposals/.test(document.querySelector('[data-testid="boring-decision-empty"]')?.textContent ?? ""), null, { timeout: 5_000 });
      await page.screenshot({ path: path.join(SHOTS, `r4-m1-checking-${name}.png`) });
      await page.waitForFunction(() => /waiting in projects hidden/.test(document.querySelector('[data-testid="boring-decision-empty"]')?.textContent ?? ""), null, { timeout: 20_000 });
      const seen = await page.evaluate(() => { clearInterval(window.__seenH); return window.__seen; });
      assert.ok(seen.some((x) => /Checking for proposals/.test(x)), `${name}: saw checking`);
      assert.ok(!seen.some((x) => /All clear|Lanes are running/.test(x)), `${name}: never all clear (${[...new Set(seen)].join(" | ")})`);
      assert.equal(await empty.textContent(), "1 proposal is waiting in projects hidden by the filter.");
      // Polls and manual refresh never flash all clear or checking again.
      await page.evaluate(() => { window.__seen = []; window.__seenH = setInterval(() => window.__seen.push(document.querySelector('[data-testid="boring-decision-empty"]')?.textContent ?? ""), 20); });
      await page.getByTestId("boring-proposals-waiting-show-hidden").click();
      await page.getByTestId("boring-proposals-waiting-refresh").click();
      await page.waitForTimeout(2_200);
      const after = await page.evaluate(() => { clearInterval(window.__seenH); return window.__seen; });
      assert.ok(!after.some((x) => /All clear|Lanes are running|Checking/.test(x)), `${name}: no flash on refresh (${[...new Set(after)].join(" | ")})`);
      await page.screenshot({ path: path.join(SHOTS, `r4-m1-resolved-${name}.png`) });
    } finally { await context.close(); }
  }
});

test("A4 R4 M1: delayed response with zero pending proposals shows all clear only after it resolves", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  reset(); state.proposals = { efi: [], site: [], vibesquad: [] }; state.delayMs = 1200;
  const { context, page } = await open({ width: 1440, height: 900 }, "", { waitProposals: false });
  try {
    const empty = page.getByTestId("boring-decision-empty");
    await page.waitForFunction(() => /Checking for proposals/.test(document.querySelector('[data-testid="boring-decision-empty"]')?.textContent ?? ""), null, { timeout: 5_000 });
    assert.equal(await page.getByTestId("boring-decision-empty-checking").count(), 1, "empty state also says checking");
    assert.doesNotMatch(await empty.textContent(), /Lanes are running/);
    await page.waitForFunction(() => !/Checking for proposals/.test(document.querySelector('[data-testid="boring-decision-empty"]')?.textContent ?? ""), null, { timeout: 20_000 });
    const hasWaitingInChat = (await page.getByTestId("decide-waiting-in-chat").count()) > 0;
    if (hasWaitingInChat) {
      assert.match(await empty.textContent(), /^No open decisions · \d+ waiting in chat below\.$/);
    } else {
      assert.equal(await empty.textContent(), "No open decisions right now. Lanes are running on their own.");
    }
  } finally { await context.close(); }
});

test("A4 R4 M1: failed proposals check shows Couldn't check with Retry, never all clear; retry recovers", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const [name, vp, light] of [["1440-dark", { width: 1440, height: 900 }, false], ["601-light", { width: 601, height: 844 }, true]]) {
    reset(); state.failPending = true; state.proposals = { efi: [prop("prop-aaaa0001", "main-game")], site: [], vibesquad: [] };
    const { context, page } = await open(vp);
    try {
      if (light) await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      const empty = page.getByTestId("boring-decision-empty");
      await page.getByTestId("boring-proposals-waiting-error").first().waitFor();
      assert.match(await empty.textContent(), /couldn't check proposals/i);
      assert.doesNotMatch(await empty.textContent(), /All clear|Lanes are running/);
      const retry = page.getByTestId("boring-proposals-waiting-refresh");
      assert.equal((await retry.textContent()).trim(), "Retry proposals");
      await page.screenshot({ path: path.join(SHOTS, `r4-m1-error-${name}.png`) });
      state.failPending = false;
      await retry.click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="boring-proposals-waiting-row"]').length === 1);
      assert.equal(await page.getByTestId("boring-proposals-waiting-error").count(), 0);
      assert.doesNotMatch(await empty.textContent(), /All clear|Lanes are running|couldn't check/i);
    } finally { await context.close(); }
  }
});

test("BoringProposalsWaiting aborts in-flight proposals/find on unmount", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  reset(); state.delayMs = 2000;
  const { context, page } = await open({ width: 1440, height: 900 }, "", { waitProposals: false });
  const aborted = [];
  const pageErrors = [];
  page.on("requestfailed", (req) => {
    if (req.url().includes("/__vibesquad/proposals/find") && req.failure()?.errorText === "net::ERR_ABORTED") aborted.push(req.url());
  });
  page.on("pageerror", (e) => pageErrors.push(e));
  try {
    await page.waitForFunction(() => /Checking for proposals/.test(document.querySelector('[data-testid="boring-decision-empty"]')?.textContent ?? ""), null, { timeout: 5_000 });
    await page.getByRole("button", { name: "Go to Home" }).click();
    await page.getByTestId("boring-home-view").waitFor({ timeout: 10_000 });
    await page.waitForTimeout(2200);
    assert.ok(aborted.length > 0, "in-flight proposals/find requests were aborted on unmount");
    assert.deepEqual(pageErrors, []);
  } finally { await context.close(); }
});

// Contrast of the text against what is really painted behind it (the new look's buttons are images, so CSS colours alone say nothing).
async function paintedContrast(page, locator) {
  await page.mouse.move(0, 0);
  const png = (await locator.screenshot()).toString("base64");
  const color = await locator.evaluate((e) => getComputedStyle(e).color);
  return page.evaluate(async ({ png, color }) => {
    const img = new Image(); img.src = `data:image/png;base64,${png}`; await img.decode();
    const c = Object.assign(document.createElement("canvas"), { width: img.width, height: img.height }).getContext("2d", { willReadFrequently: true });
    c.drawImage(img, 0, 0);
    // The most common pixel in the middle band is the button face behind the words.
    const seen = new Map(), d = c.getImageData(8, Math.floor(img.height * 0.3), img.width - 16, Math.max(1, Math.floor(img.height * 0.4))).data;
    for (let i = 0; i < d.length; i += 4) { const k = `${d[i]},${d[i + 1]},${d[i + 2]}`; seen.set(k, (seen.get(k) ?? 0) + 1); }
    const face = [...seen].sort((a, b) => b[1] - a[1])[0][0].split(",").map(Number);
    c.clearRect(0, 0, 1, 1); c.fillStyle = color; c.fillRect(0, 0, 1, 1);
    const ink = [...c.getImageData(0, 0, 1, 1).data].slice(0, 3);
    const lum = (rgb) => rgb.map((v) => v / 255).map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
    const [hi, lo] = [lum(face), lum(ink)].sort((a, b) => b - a);
    return (hi + 0.05) / (lo + 0.05);
  }, { png, color });
}

for (const theme of ["dark", "light"]) {
  test(`new look (${theme}): the card reads in plain words, its buttons are readable, and approving sends the same request`, { timeout: 120_000 }, async (t) => {
    if (unavailable) return t.skip(unavailable);
    reset();
    const { context, page } = await open({ width: 1440, height: 900 }, "", { skin: "final-mock", theme, waitProposals: false });
    try {
      assert.equal(await page.locator("html").getAttribute("data-skin"), "final-mock");
      assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
      await page.locator(".bdd-mock-q-row").filter({ hasText: "Fixture prop-aaaa0001" }).click();
      const card = page.locator('[data-testid="proposal-apply-card"][data-proposal-id="prop-aaaa0001"]');
      const main = card.getByTestId("proposal-apply-btn");
      await main.waitFor();
      assert.equal(await main.textContent(), "Go ahead");
      const readable = async (id) => {
        const ratio = await paintedContrast(page, card.getByTestId(id));
        t.diagnostic(`${theme} ${id} ${ratio.toFixed(2)}:1`);
        assert.ok(ratio >= 4.5, `${id} ${ratio.toFixed(2)}:1`);
      };
      for (const id of ["proposal-apply-btn", "proposal-apply-open", "proposal-apply-notnow"]) await readable(id);
      await main.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(SHOTS, `plain-decide-${theme}.png`) });
      await card.screenshot({ path: path.join(SHOTS, `plain-card-${theme}.png`) });
      await main.click();
      await readable("proposal-apply-undo");
      await card.screenshot({ path: path.join(SHOTS, `plain-card-waiting-${theme}.png`) });
      await page.getByTestId("boring-proposals-authorized-heading").waitFor({ timeout: 25_000 });
      assert.match(await page.getByTestId("boring-proposals-authorized-heading").textContent(), /^You just approved/);
      await readable("proposal-apply-revoke");
      assert.deepEqual(state.authorizeCalls, [{ lane: "main-game", team: "efi", proposalId: "prop-aaaa0001", revision: 2 }]);
    } finally { await context.close(); }
  });
}
