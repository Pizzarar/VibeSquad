// UX-C (docs/UX_REVIEW_PROCESS.md section 3C): the Normal-mode (data-vibe=boring) UX invariants as Playwright tests
// against `?demo=1` at 3200x1800. Reuses the overlap guard's harness (scripts/ui-overlap/env.mjs: Playwright/Edge resolution,
// dist build, static server, API mocks) and the app's own data-testids. Skips cleanly when no browser is available.
//
// A failing invariant is a real finding: its assertion stays as written and the test is marked
// `{ skip: 'known failure idea-pending: ...' }` until the owning lane fixes it (then drop the skip).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import * as E from "../scripts/ui-overlap/env.mjs";

const OUT = path.join(os.tmpdir(), "normal-invariants");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tid = (id) => `[data-testid="${id}"]`;

// The demo cast has one registered project (VibeSquad); register a second so cross-project invariants (2, 4, 5) mean something.
const TEAM = (id, name, lanes) => ({ id, name, color: "#6cc0f5", leadFlagTokens: 150000, leadAutoHandoffTokens: 250000, leadHardCapTokens: 300000, brainstormWarnTokens: 80000, brainstormRestartTokens: 150000, lanes, paths: [name] });
const REGISTRY = { ...E.TEAMS_REGISTRY, revision: "normal-invariants", teams: [...E.TEAMS_REGISTRY.teams, TEAM("efi", "Escape From Idle", [{ id: "main-game", name: "Main game", paths: ["EFI"] }, { id: "ui-lab", name: "UI Lab", paths: ["EFI"] }])] };
const PROJECT_NAME = Object.fromEntries(REGISTRY.teams.map((t) => [t.id, t.name]));

// agent id -> project name, read from the demo cast itself (src/demo.tsx): `team: "x"` on the line, or the vs() helper = vibesquad.
const DEMO_TEAM = {};
for (const line of fs.readFileSync(path.join(E.REPO_ROOT, "src", "demo.tsx"), "utf8").split("\n")) {
  const title = /\bid: "(demo-[\w-]+)"/.exec(line)?.[1];
  if (!title) continue;
  const team = /\bteam: "(\w+)"/.exec(line)?.[1] ?? (/\bvs\(/.test(line) ? "vibesquad" : null);
  if (team) DEMO_TEAM[title] = PROJECT_NAME[team] ?? team;
}

const STEP_MS = E.DEFAULT_STEP_TIMEOUT_MS;
const LAUNCH_MS = E.DEFAULT_LAUNCH_TIMEOUT_MS;
const CLOSE_MS = E.DEFAULT_CLOSE_TIMEOUT_MS;
const CASE_MS = 90_000;
const TEST_MS = 120_000;
const BEFORE_MS = E.LOCK_WAIT_MS + E.VITE_BUILD_MS + 90_000;
const AFTER_MS = 30_000;

const activeChildHandles = () =>
  typeof process._getActiveHandles === "function"
    ? new Set(process._getActiveHandles().filter((h) => h && Number.isInteger(h.pid) && typeof h.kill === "function"))
    : new Set();

let unavailable = null, server = null, browser = null, ctx = null, page = null, baseUrl = "", forceClose = false;
let preLaunchKids = null;
const spawnedKids = new Set();
const captureNewKids = () => {
  if (!preLaunchKids) return [];
  for (const h of activeChildHandles()) {
    if (!preLaunchKids.has(h)) spawnedKids.add(h);
  }
  return [...spawnedKids];
};
let cleanupPromise = null;
const teardown = (force = false) => {
  cleanupPromise ??= (async () => {
    if (!force && ctx) {
      await E.withStepTimeout("context.close", () => ctx.close(), CLOSE_MS).catch(() => {});
    }
    await Promise.all([
      E.closeServer(server, CLOSE_MS),
      E.closeBrowser(browser, { timeoutMs: CLOSE_MS, force, extraProcs: captureNewKids() }),
    ]);
  })();
  return cleanupPromise;
};

before(async (t) => {
  const signal = t?.signal;
  const step = (label, work, ms = STEP_MS) => E.withStepTimeout(label, work, ms, { signal });
  const pw = E.resolvePlaywright({ npx: false });
  if (!pw) { unavailable = E.PLAYWRIGHT_MISSING; return; }
  const exe = E.findBrowser();
  if (!exe) { unavailable = "No Edge/Chrome executable found (set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH)."; return; }
  try {
    await step("ensureDist", () => E.ensureDist(), E.LOCK_WAIT_MS + E.VITE_BUILD_MS + 5_000);
    ({ server, baseUrl } = await step("serveDist", () => E.serveDist()));
    preLaunchKids = activeChildHandles();
    const launchPromise = Promise.resolve().then(() =>
      pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"], timeout: LAUNCH_MS }),
    );
    launchPromise.then(
      (b) => { if (forceClose || signal?.aborted) void E.closeBrowser(b, { timeoutMs: CLOSE_MS, force: true, extraProcs: captureNewKids() }); },
      () => {},
    );
    browser = await step("chromium.launch", () => launchPromise, LAUNCH_MS + 2_000);
    captureNewKids();
    ctx = await step("browser.newContext", () => browser.newContext({ viewport: { width: 3200, height: 1800 } }));
    ctx.setDefaultTimeout?.(STEP_MS);
    ctx.setDefaultNavigationTimeout?.(STEP_MS);
    await step("ctx.addInitScript", () => ctx.addInitScript(`try { localStorage.clear(); sessionStorage.clear(); localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring" })); localStorage.setItem("vs.vibePicked", "1"); } catch {}`));
    await step("installRoutes", () => E.installRoutes(ctx));
    await step("ctx.route(api/teams)", () => ctx.route("**/api/teams", (r) => (r.request().method() === "GET" ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(REGISTRY) }) : r.fallback())));
    fs.mkdirSync(OUT, { recursive: true });
  } catch (err) {
    forceClose = true;
    await teardown(true);
    throw err;
  }
}, { timeout: BEFORE_MS });

after(async () => {
  await teardown(forceClose);
}, { timeout: AFTER_MS });

const load = async (query = "") => {
  await page.goto(`${baseUrl}/?demo=1${query}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.locator(tid("boring-app")).waitFor({ timeout: 15000 });
  await page.locator(tid("boring-station-bar")).waitFor();
  const destination = query.includes("&agent=") ? "boring-agent-header" : "boring-home-view";
  await page.locator(tid(destination)).waitFor();
};
const shot = async (name) => {
  const f = path.join(OUT, `${name}.png`);
  await E.withStepTimeout(`${name}: screenshot`, () => page.screenshot({ path: f, timeout: 5_000 }), 5_000);
  return path.relative(E.REPO_ROOT, f);
};
const guard = (name, fn) => async (t) => {
  if (unavailable) return t.skip(unavailable);
  const onAbort = () => { forceClose = true; };
  t.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    page = await E.withStepTimeout("ctx.newPage", () => ctx.newPage(), STEP_MS, { signal: t.signal });
    await E.withStepTimeout(name, () => fn(t), CASE_MS, { signal: t.signal });
  } catch (e) {
    const timedOut = /timed out after \d+ms|aborted/.test(String(e?.message ?? ""));
    if (timedOut) forceClose = true;
    const shotPath = timedOut ? "skipped-after-timeout" : await shot(name).catch(() => "n/a");
    e.message += `\n(screenshot: ${shotPath})`;
    throw e;
  } finally {
    t.signal?.removeEventListener("abort", onAbort);
    if (page && !forceClose) await E.withStepTimeout("page.close", () => page.close(), CLOSE_MS);
  }
};

// ── probes ──────────────────────────────────────────────────────────────────
const station = () => page.getByTestId("boring-station-bar");
const queue = () => page.getByTestId("boring-needs-you");
const needsOpen = () => queue().getByTestId("boring-needs-you-item").locator('[data-testid^="boring-needs-open-"]');
const homeCard = (id) => page.getByTestId(`home-project-${id}`);
const openHome = async () => {
  await station().getByRole("button", { name: "Home", exact: true }).click();
  await page.getByTestId("boring-home-view").waitFor();
};
const openDecide = async () => {
  await station().getByTestId("boring-decisions-nav").click();
  await queue().waitFor();
};
const openProject = async (id) => {
  await homeCard(id).getByRole("button", { name: PROJECT_NAME[id], exact: true }).click();
  await page.getByTestId("boring-project-view").waitFor();
};
const openAgent = () => page.getByTestId("boring-agent-header").getAttribute("data-agent-id");
const projectCrumb = () => station().getByTestId("boring-crumb-project").innerText();
const currentItems = () => station().locator('[aria-current="page"]:visible');
const readCount = async (locator) => {
  const label = await locator.innerText();
  const count = /\d+/.exec(label);
  assert.ok(count, `missing badge count in "${label}"`);
  return Number(count[0]);
};
const queueCount = () => readCount(queue().getByTestId("boring-needs-you-count"));
const stationCount = () => readCount(station().getByTestId("boring-decisions-nav-count"));
const projectBadge = async (id) => {
  await homeCard(id).waitFor();
  const badge = homeCard(id).locator(".home-project-status .home-attention");
  return await badge.count() ? readCount(badge) : 0;
};

const pickQueueTarget = async (index) => {
  const row = queue().getByTestId("boring-needs-you-item").nth(index);
  return {
    project: await row.locator(".boring-needs-proj").innerText(),
    agent: (await needsOpen().nth(index).getAttribute("data-testid")).replace("boring-needs-open-", ""),
  };
};

const STATES = [
  { id: "initial", current: "Home", go: () => load() },
  { id: "decide", current: "boring-decisions-nav", go: async () => { await load(); await openDecide(); } },
  { id: "project", current: "boring-crumb-lane", go: async () => { await load(); await openProject("vibesquad"); } },
  { id: "lane-click", current: "boring-crumb-agent", go: async () => {
    await load();
    await openProject("efi");
    await page.getByTestId("boring-project-lead-main-game").click();
    return { project: PROJECT_NAME.efi, agent: "demo-lead-efi" };
  } },
  { id: "ctrl-j", current: "boring-crumb-agent", go: async () => {
    await load();
    await openDecide();
    const target = await pickQueueTarget(0);
    await openHome();
    await page.keyboard.press("Control+J");
    return target;
  } },
  { id: "needs-you-click", current: "boring-crumb-agent", go: async () => {
    await load();
    await openDecide();
    const target = await pickQueueTarget(2);
    await needsOpen().nth(2).click();
    return target;
  } },
  { id: "deep-link-agent", current: "boring-crumb-agent", go: async () => {
    await load("&agent=demo-art-o");
    return { project: PROJECT_NAME.vibesquad, agent: "demo-art-o" };
  } },
];

test("1. Decide and tab title counts equal all Needs-you rows", { timeout: TEST_MS }, guard("inv1", async () => {
  await load();
  await openDecide();
  const count = await queueCount();
  assert.ok(count > 0, "demo should have Needs-you items");
  assert.equal(await queue().getByTestId("boring-needs-you-more").count(), 0, "Decide shows the full queue");
  assert.equal(await queue().getByTestId("boring-needs-you-item").count(), count);
  assert.equal(await stationCount(), count);
  const titleN = await page.evaluate(() => Number(/^\((\d+)\+?\)/.exec(document.title)?.[1] ?? 0));
  assert.equal(titleN, count, `title "${await page.title()}" vs Needs you ${count}`);
}));

// Playwright's clock must be installed before the page creates its timers: load with it, then jump past the stall threshold.
const loadClocked = async () => {
  await page.clock.install({ time: Date.now() });
  await load();
};

test("1b. Tab title count == Needs-you count, also after the clock passes the stall threshold", { timeout: TEST_MS }, guard("inv1b", async () => {
  await loadClocked();
  await openDecide();
  const read = () => page.evaluate(() => ({
    count: Number(document.querySelector('[data-testid="boring-needs-you-count"]')?.textContent?.trim() ?? 0),
    station: Number(/\d+/.exec(document.querySelector('[data-testid="boring-decisions-nav-count"]')?.textContent ?? "")?.[0]),
    title: Number(/^\((\d+)\+?\)/.exec(document.title)?.[1] ?? 0),
  }));
  const t0 = await read();
  assert.ok(t0.count > 0);
  assert.equal(t0.station, t0.count);
  assert.equal(t0.title, t0.count, `t0: ${JSON.stringify(t0)}`);
  await page.clock.fastForward(66 * 60_000);
  await sleep(600);
  const t1 = await read();
  assert.ok(t1.count > t0.count, `stalled agents join the count after 66m: ${JSON.stringify([t0, t1])}`);
  assert.equal(t1.station, t1.count);
  assert.equal(t1.title, t1.count, `+66m: ${JSON.stringify(t1)}`);
}));

test("1c. Title count == Needs-you count at off-tick offsets across the stall line (one shared now tick)", { timeout: TEST_MS }, guard("inv1c", async () => {
  await loadClocked();
  await openDecide();
  const read = () => page.evaluate(() => ({
    count: Number(document.querySelector('[data-testid="boring-needs-you-count"]')?.textContent?.trim() ?? 0),
    station: Number(/\d+/.exec(document.querySelector('[data-testid="boring-decisions-nav-count"]')?.textContent ?? "")?.[0]),
    title: Number(/^\((\d+)\+?\)/.exec(document.title)?.[1] ?? 0),
  }));
  for (const ms of [9 * 60_000 + 45_000, 30_000, 10_000 + 15_000]) {
    await page.clock.fastForward(ms);
    await sleep(400);
    const t = await read();
    assert.ok(t.count > 0);
    assert.equal(t.station, t.count);
    assert.equal(t.title, t.count, `after +${ms}ms: ${JSON.stringify(t)}`);
  }
}));

test("2. Home project badges sum to the Decide Needs-you count", { timeout: TEST_MS }, guard("inv2", async () => {
  await load();
  const badges = await Promise.all(REGISTRY.teams.map(async ({ id }) => ({ id, count: await projectBadge(id) })));
  await openDecide();
  const count = await queueCount();
  assert.ok(count > 0);
  assert.equal(badges.reduce((sum, badge) => sum + badge.count, 0), count, JSON.stringify(badges));
}));

const checkProjectBadgeBreakdown = async () => {
  const mismatches = [];
  for (const { id } of REGISTRY.teams) {
    const total = await projectBadge(id);
    await openProject(id);
    assert.equal(await projectCrumb(), PROJECT_NAME[id]);
    const badges = await page.getByTestId("boring-project-view")
      .locator(".boring-project-desk .boring-badge:visible, .boring-project-lane-strip .boring-badge:visible").allTextContents();
    const breakdown = badges.reduce((sum, badge) => sum + Number(/\d+/.exec(badge)?.[0]), 0);
    if (breakdown !== total) mismatches.push(`${id}: Home ${total} vs project ${breakdown} (${badges.join(", ")})`);
    await openHome();
  }
  assert.deepEqual(mismatches, []);
};

test("2b. Trinity, Desk workers and lane badges sum to each Home project badge", { timeout: TEST_MS }, guard("inv2b", async () => {
  await load();
  await checkProjectBadgeBreakdown();
}));

test("2c. Project badge breakdown still holds after the stall threshold (R8-6)", { timeout: TEST_MS }, guard("inv2c", async () => {
  await loadClocked();
  await page.clock.fastForward(66 * 60_000);
  await sleep(600);
  await checkProjectBadgeBreakdown();
}));

test("3. Exactly one visible station or breadcrumb is current in every state", { timeout: TEST_MS }, guard("inv3", async () => {
  for (const state of STATES) {
    const target = await state.go();
    if (target) assert.equal(await openAgent(), target.agent, state.id);
    const items = await currentItems().evaluateAll(elements => elements.map(element => element.getAttribute("data-testid") ?? element.getAttribute("aria-label")));
    assert.deepEqual(items, [state.current], state.id);
  }
}));

test("4. Breadcrumb project = navigation target project = open agent project", { timeout: TEST_MS }, guard("inv4", async () => {
  await load();
  assert.equal(await page.getByTestId("boring-agent-header").count(), 0, "Home starts without a chat");
  let previous = null;
  for (const state of STATES.filter(({ current }) => current === "boring-crumb-agent")) {
    const target = await state.go();
    const agent = await openAgent();
    assert.notEqual(agent, previous, `${state.id}: open agent must change`);
    assert.equal(agent, target.agent, state.id);
    assert.equal(await projectCrumb(), target.project, state.id);
    assert.equal(DEMO_TEAM[agent], target.project, state.id);
    previous = agent;
  }
}));

test("5. Every project has an always-visible Trinity above its separate lane strip", { timeout: TEST_MS }, guard("inv5", async () => {
  await load();
  for (const { id } of REGISTRY.teams) {
    await openProject(id);
    assert.equal(await projectCrumb(), PROJECT_NAME[id]);
    const trinity = page.getByTestId("boring-project-trinity");
    const lanes = page.getByTestId("boring-lane-strip");
    assert.ok(await trinity.isVisible(), `${id}: Trinity visible on entry`);
    assert.ok(await lanes.isVisible(), `${id}: lane strip visible on entry`);
    assert.equal(await page.locator('[data-testid="boring-project-trinity"] + [data-testid="boring-lane-strip"]').count(), 1);
    for (const role of ["overlord", "riffbot", "bugs"]) {
      const tile = `boring-project-core-${role}`;
      assert.ok(await trinity.getByTestId(tile).isVisible(), `${id}: ${role} visible on entry`);
      assert.equal(await lanes.getByTestId(tile).count(), 0);
    }
    const headerBox = await trinity.boundingBox();
    const laneBox = await lanes.boundingBox();
    assert.ok(headerBox.y + headerBox.height <= laneBox.y, `${id}: Trinity and lanes must not overlap`);
    await openHome();
  }
}));

test("6. No agent title appears more than twice in the visible viewport", { timeout: TEST_MS }, guard("inv6", async () => {
  await load();
  await openDecide();
  const queuedTitles = await queue().locator(".boring-needs-who").allTextContents();
  assert.ok(queuedTitles.length > 0);
  const bad = [];
  for (const s of STATES) {
    const target = await s.go();
    if (target) assert.equal(await openAgent(), target.agent, s.id);
    const counts = await page.evaluate((queuedTitles) => {
      const vw = innerWidth, vh = innerHeight;
      const inView = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw && getComputedStyle(e).visibility !== "hidden"; };
      const titles = new Set([...queuedTitles, ...[...document.querySelectorAll('.boring-needs-who, [data-testid^="boring-project-worker-"] .boring-row-label, [data-testid^="boring-worker-"]:not([data-testid^="boring-worker-why"]) .boring-row-label, [data-testid="boring-agent-name"], [data-testid^="boring-top-worker-"]')].map((e) => e.textContent)].map((t) => t.trim()).filter((t) => t.length > 3));
      const out = {};
      for (const e of document.querySelectorAll("body *")) {
        if (e.children.length || !inView(e)) continue;
        // The open chat header is excluded from the two navigation hits.
        if (e.closest('[data-testid="boring-agent-header"]')) continue;
        // The Workers detail view includes the complete roster.
        if (e.closest('.boring-ctx-worker')) continue;
        const t = e.textContent.trim();
        if (titles.has(t)) out[t] = (out[t] ?? 0) + 1;
      }
      return out;
    }, queuedTitles);
    const over = Object.entries(counts).filter(([, n]) => n > 2);
    if (over.length) { bad.push(`${s.id}: ${JSON.stringify(over)}`); await shot(`inv6-${s.id}`); }
  }
  assert.deepEqual(bad, [], bad.join("\n"));
}));

test("7. The sidebar is absent and its footer takes up no space in every state", { timeout: TEST_MS }, guard("inv7", async () => {
  for (const s of STATES) {
    const target = await s.go();
    if (target) assert.equal(await openAgent(), target.agent, s.id);
    assert.equal(await page.locator(`${tid("boring-sidebar")}, .boring-sidebar`).count(), 0, s.id);
    assert.equal(await page.getByTestId("boring-sidebar-footer").count(), 0, s.id);
  }
}));

test("8. A Needs-you reason shows at least 40 characters before truncating", { timeout: TEST_MS }, guard("inv8", async () => {
  await load();
  await openDecide();
  const rows = await queue().locator(".boring-needs-reason").evaluateAll(elements => elements.map((e) => {
    const text = e.textContent;
    const truncated = e.scrollWidth > e.clientWidth || e.scrollHeight > e.clientHeight;
    if (!truncated) return { text, truncated, visibleChars: text.length };
    const range = document.createRange();
    const bounds = e.getBoundingClientRect();
    let visibleChars = 0;
    for (const node of e.childNodes) {
      if (node.nodeType !== Node.TEXT_NODE) continue;
      for (let i = 0; i < node.length; i++) {
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const rect = range.getBoundingClientRect();
        if (rect.right <= bounds.right && rect.bottom <= bounds.bottom) visibleChars++;
      }
    }
    return { text, truncated, visibleChars };
  }));
  assert.ok(rows.length > 0);
  const bad = rows.filter((r) => r.truncated && r.visibleChars < 40);
  assert.deepEqual(bad, [], `truncated below 40 chars: ${JSON.stringify(bad)}`);
}));

test("9. Needs-you counts stay stable when opening and closing each agent, including after 66m", { timeout: TEST_MS }, guard("inv9", async () => {
  await loadClocked();
  await openDecide();
  const snap = async () => ({ count: await queueCount(), badge: await stationCount() });
  const agents = () => needsOpen().evaluateAll(elements => elements.map(element => element.dataset.testid.replace("boring-needs-open-", "")));
  const pass = async (label) => {
    const before = await snap();
    const expectedAgents = await agents();
    assert.ok(expectedAgents.length > 0, `${label}: demo should list Needs-you rows`);
    assert.equal(before.count, expectedAgents.length, label);
    assert.equal(before.badge, before.count, label);
    for (const agent of expectedAgents) {
      await queue().getByTestId(`boring-needs-open-${agent}`).click();
      assert.equal(await openAgent(), agent, label);
      assert.equal(await stationCount(), before.badge, `${label}: while ${agent} is open`);
      await openDecide();
      assert.equal(await page.getByTestId("boring-agent-header").count(), 0, label);
      assert.deepEqual(await snap(), before, `${label}: after closing ${agent}`);
    }
  };
  // R4-1: count the quiet agent without a tool, and exclude the quiet agent with a tool in flight.
  const titles = await queue().locator(".boring-needs-who").allTextContents();
  assert.ok(titles.some(title => title.startsWith("Mechanical - rename sweep")), JSON.stringify(titles));
  assert.ok(!titles.some(title => title.startsWith("Art Director")), JSON.stringify(titles));
  await pass("t0");
  await page.clock.fastForward(66 * 60_000);
  await sleep(600);
  await pass("+66m");
}));

test("10. (R6-2) Ctrl+J opens Needs-you row 0, the same list the count renders", { timeout: TEST_MS }, guard("inv10", async () => {
  await load();
  await openDecide();
  const { agent } = await pickQueueTarget(0);
  await openHome();
  await page.keyboard.press("Control+J");
  assert.equal(await openAgent(), agent, "Ctrl+J target must be Needs-you row 0");
}));
