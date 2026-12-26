// UX-C (docs/UX_REVIEW_PROCESS.md section 3C): the Normal-mode (data-vibe=boring) UX invariants as Playwright tests
// against `?demo=1` at 3200x1800. Reuses the overlap guard's harness (scripts/ui-overlap/env.mjs: Playwright/Edge resolution,
// dist build, static server, API mocks) and the app's own data-testids. Skips cleanly when no browser is available.
//
// Updated for One Decide (idea-3140):
// - Decide total, top tab, tab title, Home project badges and Decide project pills all equal awake answerable asks + waiting proposals.
// - "Waiting in chat" and "Stopped with an error" live in their own sections on Decide with their own counts, outside the Decide total.
// - Project view Desk/lane badges count attention items (Waiting in chat + Stopped with an error) for that project.
// - Ctrl+J opens One Decide.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import * as E from "../scripts/ui-overlap/env.mjs";

const OUT = path.join(os.tmpdir(), "normal-invariants");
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

const makeAsk = (id, squad, lane, ask, ts = Date.now() - 60_000) => ({
  id,
  squad,
  squadName: PROJECT_NAME[squad] ?? squad,
  lane,
  ask,
  decides: `Changes ${squad} behavior.`,
  kind: "choice",
  lean: "Option A",
  alts: ["Option B"],
  ts,
  at: new Date(ts).toISOString(),
  asker: { id: `mock-asker-${squad}`, title: `${squad} lead`, live: true },
});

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
    await step("ctx.addInitScript", () => ctx.addInitScript(`try { localStorage.clear(); sessionStorage.clear(); localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring" })); localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); } catch {}`));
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
const mockDecisions = async (items) => {
  await page.route("**/__vibesquad/decisions", (r) =>
    r.request().method() === "GET"
      ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, items }) })
      : r.fallback(),
  );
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
const desk = () => page.getByTestId("boring-decision-desk");
const waitingSection = () => page.getByTestId("decide-waiting-in-chat");
const waitingRows = () => waitingSection().locator('[data-row-type="waiting-in-chat"]');
const stoppedFold = () => page.getByTestId("decide-stopped-agents");
const stoppedRows = () => stoppedFold().locator(".boring-decision-stopped-item");
const homeCard = (id) => page.getByTestId(`home-project-${id}`);
const openHome = async () => {
  await station().getByRole("button", { name: "Home", exact: true }).click();
  await page.getByTestId("boring-home-view").waitFor();
};
const openDecide = async () => {
  await station().getByTestId("boring-decisions-nav").click();
  await desk().waitFor();
  await page.getByTestId("one-decide-count").waitFor();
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
const titleCount = () => page.evaluate(() => Number(/^\((\d+)\+?\)/.exec(document.title)?.[1] ?? 0));
const decideTotal = () => readCount(page.getByTestId("one-decide-count"));
const stationCount = () => readCount(station().getByTestId("boring-decisions-nav-count"));
const waitingCount = async () => (await waitingSection().count()) ? readCount(page.getByTestId("decide-waiting-in-chat-count")) : 0;
const waitForWaitingAbove = (prev) => page.waitForFunction((n) => {
  const el = document.querySelector('[data-testid="decide-waiting-in-chat-count"]');
  const m = el && /\d+/.exec(el.textContent || "");
  return !!m && Number(m[0]) > n;
}, prev);
const settleFrames = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const stoppedCount = async () => {
  if (!(await stoppedFold().count())) return 0;
  return readCount(stoppedFold().locator(".boring-decision-stopped-summary"));
};
const expandWaiting = async () => {
  const more = page.getByTestId("decide-waiting-in-chat-more");
  if ((await more.count()) && (await more.getAttribute("aria-expanded")) !== "true") {
    await more.click();
  }
};
const expandStopped = async () => {
  if (!(await stoppedFold().count())) return;
  const open = await stoppedFold().evaluate((el) => el.open);
  if (!open) await stoppedFold().locator("summary").click();
};
const projectBadge = async (id) => {
  await homeCard(id).waitFor();
  const badge = homeCard(id).locator(".home-project-status .home-attention");
  return await badge.count() ? readCount(badge) : 0;
};
const pillCount = async (id) => {
  const pill = page.getByTestId(`boring-decision-pill-${id}`);
  return (await pill.count()) ? readCount(pill.locator(".boring-decision-pill-count")) : 0;
};
const decideAttentionByProject = async () => {
  await openDecide();
  await expandWaiting();
  await expandStopped();
  const counts = Object.fromEntries(REGISTRY.teams.map(({ id }) => [PROJECT_NAME[id], 0]));
  const waitingProjects = await waitingRows().locator(".boring-decision-offscreen-squad").allTextContents();
  for (const name of waitingProjects) {
    const key = name.trim();
    if (key in counts) counts[key] += 1;
  }
  if (await stoppedFold().count()) {
    const stoppedWhos = await stoppedRows().locator(".boring-decision-stopped-who").allTextContents();
    for (const who of stoppedWhos) {
      const proj = who.split("›")[0].trim();
      if (proj in counts) counts[proj] += 1;
    }
  }
  return counts;
};
const pickWaitingTarget = async (index) => {
  await expandWaiting();
  const row = waitingRows().nth(index);
  const testid = await row.getAttribute("data-testid");
  return {
    project: (await row.locator(".boring-decision-offscreen-squad").innerText()).trim(),
    agent: testid.replace("decide-waiting-in-chat-", ""),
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
  { id: "ctrl-j", current: "boring-decisions-nav", go: async () => {
    await load();
    await page.keyboard.press("Control+J");
    await desk().waitFor();
  } },
  { id: "waiting-in-chat-click", current: "boring-crumb-agent", go: async () => {
    await load();
    await openDecide();
    const target = await pickWaitingTarget(0);
    await waitingRows().nth(0).getByRole("button", { name: "Open chat" }).click();
    return target;
  } },
  { id: "deep-link-agent", current: "boring-crumb-agent", go: async () => {
    await load("&agent=demo-art-o");
    return { project: PROJECT_NAME.vibesquad, agent: "demo-art-o" };
  } },
];

test("1. Decide total, top tab, tab title, Home badges and project pills agree; Waiting in chat and Stopped have separate counts", { timeout: TEST_MS }, guard("inv1", async () => {
  await load();
  await openDecide();
  const total = await decideTotal();
  assert.equal(total, 0, "default demo has 0 logged asks / proposals");
  assert.equal(await stationCount(), total);
  assert.equal(await titleCount(), total, `title "${await page.title()}" vs Decide ${total}`);
  // Waiting in chat & Stopped with an error live in their own sections outside the Decide total.
  await waitingSection().waitFor();
  const wCount = await waitingCount();
  assert.ok(wCount > 0, "demo should have Waiting in chat rows");
  await expandWaiting();
  assert.equal(await waitingRows().count(), wCount);
  await stoppedFold().waitFor();
  const sCount = await stoppedCount();
  assert.ok(sCount > 0, "demo should have Stopped with an error rows");
  await expandStopped();
  assert.equal(await stoppedRows().count(), sCount);

  // Now check non-zero agreement across Decide total, top tab, tab title, Home badges and project pills.
  await mockDecisions([
    makeAsk("ask-vs-1", "vibesquad", "ui-bois", "Ship UI pass?"),
    makeAsk("ask-efi-1", "efi", "main-game", "Approve save format?"),
  ]);
  await load();
  const homeBadges = Object.fromEntries(await Promise.all(REGISTRY.teams.map(async ({ id }) => [id, await projectBadge(id)])));
  assert.deepEqual(homeBadges, { vibesquad: 1, efi: 1 });
  assert.equal(await stationCount(), 2);
  assert.equal(await titleCount(), 2, `title "${await page.title()}" vs Decide 2`);
  await openDecide();
  assert.equal(await decideTotal(), 2);
  assert.equal(await stationCount(), 2);
  assert.equal(await titleCount(), 2, `title "${await page.title()}" vs Decide 2`);
  assert.equal(await pillCount("vibesquad"), homeBadges.vibesquad);
  assert.equal(await pillCount("efi"), homeBadges.efi);
  assert.equal(await waitingCount(), wCount, "asks do not duplicate Waiting in chat rows");
  assert.equal(await stoppedCount(), sCount, "asks do not affect Stopped count");
}));

// Playwright's clock must be installed before the page creates its timers: load with it, then jump past the stall threshold.
const loadClocked = async () => {
  await page.clock.install({ time: Date.now() });
  await load();
};

test("1b. Decide total, top tab and title stay equal across the stall threshold while Waiting in chat rises at the tick", { timeout: TEST_MS }, guard("inv1b", async () => {
  await loadClocked();
  await openDecide();
  const read = async () => {
    await expandWaiting();
    return {
      decide: await decideTotal(),
      station: await stationCount(),
      title: await titleCount(),
      waiting: await waitingCount(),
      waitingRows: await waitingRows().count(),
    };
  };
  const t0 = await read();
  assert.equal(t0.station, t0.decide);
  assert.equal(t0.title, t0.decide, `t0: ${JSON.stringify(t0)}`);
  assert.ok(t0.waiting > 0);
  assert.equal(t0.waitingRows, t0.waiting);
  await page.clock.fastForward(66 * 60_000);
  await waitForWaitingAbove(t0.waiting);
  const t1 = await read();
  assert.equal(t1.decide, t0.decide, `stalls never change Decide total: ${JSON.stringify([t0, t1])}`);
  assert.equal(t1.station, t1.decide);
  assert.equal(t1.title, t1.decide, `+66m: ${JSON.stringify(t1)}`);
  assert.ok(t1.waiting > t0.waiting, `stalled agents join Waiting in chat after 66m: ${JSON.stringify([t0, t1])}`);
  assert.equal(t1.waitingRows, t1.waiting);
}));

test("1c. Counts stay synced at off-tick offsets across the stall line (one shared now tick)", { timeout: TEST_MS }, guard("inv1c", async () => {
  await loadClocked();
  await openDecide();
  const read = async () => {
    await expandWaiting();
    return {
      decide: await decideTotal(),
      station: await stationCount(),
      title: await titleCount(),
      waiting: await waitingCount(),
      waitingRows: await waitingRows().count(),
    };
  };
  for (const ms of [9 * 60_000 + 45_000, 30_000, 10_000 + 15_000]) {
    await page.clock.fastForward(ms);
    await settleFrames();
    const t = await read();
    assert.equal(t.station, t.decide, `after +${ms}ms: ${JSON.stringify(t)}`);
    assert.equal(t.title, t.decide, `after +${ms}ms: ${JSON.stringify(t)}`);
    assert.ok(t.waiting > 0);
    assert.equal(t.waitingRows, t.waiting, `after +${ms}ms: ${JSON.stringify(t)}`);
  }
}));

test("2. Home project badges sum to the Decide total (and match project pills)", { timeout: TEST_MS }, guard("inv2", async () => {
  await mockDecisions([
    makeAsk("ask-vs-1", "vibesquad", "ui-bois", "Ship UI pass?"),
    makeAsk("ask-vs-2", "vibesquad", "art-direction", "Approve palette?"),
    makeAsk("ask-efi-1", "efi", "main-game", "Approve save format?"),
  ]);
  await load();
  const badges = await Promise.all(REGISTRY.teams.map(async ({ id }) => ({ id, count: await projectBadge(id) })));
  await openDecide();
  const total = await decideTotal();
  assert.equal(total, 3);
  assert.equal(badges.reduce((sum, badge) => sum + badge.count, 0), total, JSON.stringify(badges));
  for (const { id, count } of badges) {
    assert.equal(await pillCount(id), count, `${id}: Home badge vs Decide pill`);
  }
  assert.equal(await stationCount(), total);
  assert.equal(await titleCount(), total);
}));

const checkProjectBadgeBreakdown = async () => {
  const decideAttention = await decideAttentionByProject();
  await openHome();
  const mismatches = [];
  for (const { id } of REGISTRY.teams) {
    const expectedAttention = decideAttention[PROJECT_NAME[id]] ?? 0;
    const homeDecideBadge = await projectBadge(id);
    assert.equal(homeDecideBadge, 0, `${id}: Home badge counts asks+proposals only (0 in default demo)`);
    await openProject(id);
    assert.equal(await projectCrumb(), PROJECT_NAME[id]);
    const badges = await page.getByTestId("boring-project-view")
      .locator(".boring-project-desk .boring-badge:visible, .boring-project-lane-strip .boring-badge:visible").allTextContents();
    const breakdown = badges.reduce((sum, badge) => sum + Number(/\d+/.exec(badge)?.[0]), 0);
    if (breakdown !== expectedAttention) mismatches.push(`${id}: Decide attention ${expectedAttention} vs project ${breakdown} (${badges.join(", ")})`);
    await openHome();
  }
  assert.deepEqual(mismatches, []);
  return decideAttention;
};

test("2b. Trinity, Desk workers and lane badges sum to each project's Waiting in chat + Stopped rows on Decide", { timeout: TEST_MS }, guard("inv2b", async () => {
  await load();
  const counts = await checkProjectBadgeBreakdown();
  assert.equal(counts[PROJECT_NAME.vibesquad], 4, "vibesquad: 3 waiting in chat + 1 stopped error");
  assert.equal(counts[PROJECT_NAME.efi], 1, "efi: 1 waiting in chat");
}));

test("2c. Project badge breakdown still holds after the stall threshold (R8-6)", { timeout: TEST_MS }, guard("inv2c", async () => {
  await loadClocked();
  const before = await checkProjectBadgeBreakdown();
  await openDecide();
  const beforeWaiting = await waitingCount();
  await page.clock.fastForward(66 * 60_000);
  await waitForWaitingAbove(beforeWaiting);
  const after = await checkProjectBadgeBreakdown();
  assert.ok(after[PROJECT_NAME.vibesquad] > before[PROJECT_NAME.vibesquad],
    `vibesquad stalled agents join both project badges and Decide Waiting in chat: ${JSON.stringify([before, after])}`);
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
  await expandWaiting();
  const queuedTitles = await waitingRows().locator(".boring-decision-ask").allTextContents();
  assert.ok(queuedTitles.length > 0);
  const bad = [];
  for (const s of STATES) {
    const target = await s.go();
    if (target) assert.equal(await openAgent(), target.agent, s.id);
    const counts = await page.evaluate((queuedTitles) => {
      const vw = innerWidth, vh = innerHeight;
      const inView = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw && getComputedStyle(e).visibility !== "hidden"; };
      const titles = new Set([...queuedTitles, ...[...document.querySelectorAll('.boring-decision-ask, [data-testid^="boring-project-worker-"] .boring-row-label, [data-testid^="boring-worker-"]:not([data-testid^="boring-worker-why"]) .boring-row-label, [data-testid="boring-agent-name"], [data-testid^="boring-top-worker-"]')].map((e) => e.textContent)].map((t) => t.trim()).filter((t) => t.length > 3));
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

test("8. A Waiting in chat reason shows at least 40 characters before truncating", { timeout: TEST_MS }, guard("inv8", async () => {
  await load();
  await openDecide();
  await expandWaiting();
  const rows = await waitingRows().locator(".boring-decision-decides").evaluateAll(elements => elements.map((e) => {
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

test("9. Decide and Waiting in chat counts stay stable when opening and closing each agent, including after 66m", { timeout: TEST_MS }, guard("inv9", async () => {
  await loadClocked();
  await openDecide();
  const snap = async () => ({
    decide: await decideTotal(),
    badge: await stationCount(),
    title: await titleCount(),
    waiting: await waitingCount(),
  });
  const agents = async () => {
    await expandWaiting();
    return waitingRows().evaluateAll(elements => elements.map(element => element.dataset.testid.replace("decide-waiting-in-chat-", "")));
  };
  const pass = async (label) => {
    const before = await snap();
    const expectedAgents = await agents();
    assert.ok(expectedAgents.length > 0, `${label}: demo should list Waiting in chat rows`);
    assert.equal(before.waiting, expectedAgents.length, label);
    assert.equal(before.badge, before.decide, label);
    assert.equal(before.title, before.decide, label);
    for (const agent of expectedAgents) {
      await expandWaiting();
      await page.getByTestId(`decide-waiting-in-chat-${agent}`).getByRole("button", { name: "Open chat" }).click();
      assert.equal(await openAgent(), agent, label);
      assert.equal(await stationCount(), before.badge, `${label}: while ${agent} is open`);
      await openDecide();
      assert.equal(await page.getByTestId("boring-agent-header").count(), 0, label);
      assert.deepEqual(await snap(), before, `${label}: after closing ${agent}`);
    }
  };
  // R4-1: list the quiet agent without a tool in Waiting in chat, and exclude the quiet agent with a tool in flight.
  await expandWaiting();
  const titles = await waitingRows().locator(".boring-decision-ask").allTextContents();
  assert.ok(titles.some(title => title.startsWith("Mechanical - rename sweep")), JSON.stringify(titles));
  assert.ok(!titles.some(title => title.startsWith("Art Director")), JSON.stringify(titles));
  await pass("t0");
  const t0Waiting = await waitingCount();
  await page.clock.fastForward(66 * 60_000);
  await waitForWaitingAbove(t0Waiting);
  await pass("+66m");
}));

test("10. (R6-2) Ctrl+J opens One Decide, and Waiting in chat row 0 opens its worker chat", { timeout: TEST_MS }, guard("inv10", async () => {
  await load();
  await openDecide();
  const { agent } = await pickWaitingTarget(0);
  await openHome();
  await page.keyboard.press("Control+J");
  await desk().waitFor();
  assert.equal(await station().getByTestId("boring-decisions-nav").getAttribute("aria-current"), "page");
  await waitingRows().nth(0).getByRole("button", { name: "Open chat" }).click();
  assert.equal(await openAgent(), agent, "Waiting in chat row 0 opens its worker chat");
}));
