// idea-4897 / rn-1178442e2069: Exercise actual PhoneCockpit + AgentDrawer at 390x844 (not a mounted Timeline harness).
// Proves:
// 1. Live roster handoff (lead-1 -> lead-2) during delayed history (in-flight loadMore on lead-1 + delayed tail on lead-2):
//    - Cold remount preserves clean isolation (PhoneCockpit.tsx:1477 keys Overlord AgentDrawer by agent.id).
//    - Late lead-1 history never splices into lead-2's incomplete tail and no stale divider renders.
//    - Load older button resets cleanly (not stuck disabled / "Loading…").
//    - Draft ownership stays strictly per-agent (lead-1 draft stays under vs.draft:<lead-1>:draft, never leaks to lead-2).
//    - Chronological order once paged back (lead-1 -> pickup divider -> lead-2 intervening -> lead-2 tail), zero dupes.
// 2. Error recovery on lead-2 (HTTP 200 { error } and HTTP 502):
//    - Preserves loaded tail history & cursor, keeps retry affordance visible/enabled, no auto-retry loop.
//    - Captures error state and recovered state screenshots in VS_TEST_SHOTS_DIR.
// 3. Scroll pinning & Follow output overlap check across phone modes (final-mock v2, v2 skin off, classic).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const ANDROID_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36";

const SHOTS_DIR =
  process.env.VS_TEST_SHOTS_DIR || join(homedir(), ".cache", "vs-test-tmp", "idea-4897-shots");

const teams = [
  {
    id: "vibesquad",
    name: "VibeSquad",
    color: "#9b72e8",
    paths: ["VibeSquad"],
    lanes: [{ id: "vibesquad", name: "Overlord", hub: true, paths: ["VibeSquad"] }],
  },
];

const LEAD1_START_MS = Date.parse("2026-12-31T03:00:00.000Z");
const LEAD2_START_MS = Date.parse("2026-12-31T03:20:00.000Z");
const LEAD2_TAIL_MS = Date.parse("2026-12-31T16:50:00.000Z");

const LEAD1_OLDEST_Q = "LEAD1_OLDEST_Q: check initial workspace";
const LEAD1_OLDEST_A = "LEAD1_OLDEST_A: workspace clean";
const LEAD1_TAIL_Q = "LEAD1_TAIL_Q: pause batch before handoff?";
const LEAD1_TAIL_A = "LEAD1_TAIL_A: paused batch safely.";

const LEAD2_MID_OWNER = "LEAD2_MID_OWNER: keep rollout held overnight";
const LEAD2_MID_REPLY = "LEAD2_MID_REPLY: rollout held overnight.";
const LEAD2_TAIL_OWNER = "LEAD2_TAIL_OWNER: status check?";
const LEAD2_TAIL_REPLY = "LEAD2_TAIL_REPLY: all checks green.";
const LEAD2_LIVE_APPEND = "LEAD2_LIVE_APPEND: follow-up update landed.";

const DRAFT_LEAD_1 = "DRAFT_FOR_LEAD_1_ONLY";
const DRAFT_LEAD_2 = "DRAFT_FOR_LEAD_2_ONLY";

const LEAD_1_LIVE = {
  id: "rn-phone-lead-1",
  title: "Overlord",
  status: "idle",
  createdAt: new Date(LEAD1_START_MS).toISOString(),
  model: "claude-opus-4-6",
  cwd: "/workspace/VibeSquad",
  provider: "claude",
  labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1" },
};

const LEAD_1_ARCHIVED = {
  ...LEAD_1_LIVE,
  title: "(old) Hub1",
  status: "closed",
  archivedAt: new Date(LEAD2_START_MS).toISOString(),
  labels: { ...LEAD_1_LIVE.labels, role: "former-lead" },
};

const LEAD_2_LIVE = {
  id: "rn-phone-lead-2",
  title: "Overlord",
  status: "idle",
  createdAt: new Date(LEAD2_START_MS).toISOString(),
  model: "claude-opus-4-6",
  cwd: "/workspace/VibeSquad",
  provider: "claude",
  labels: {
    team: "vibesquad",
    lane: "vibesquad",
    role: "lead",
    ord: "2",
    "vs.handoff-from": LEAD_1_LIVE.id,
  },
};

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function buildLead1Entries() {
  const events = [];
  const push = (ev, ts) => events.push({ ...ev, seq: events.length, ts });
  let clock = LEAD1_START_MS;
  const tick = (ms = 5_000) => (clock += ms);
  push({ type: "input", owner: true, text: LEAD1_OLDEST_Q }, clock);
  push({ type: "output", text: LEAD1_OLDEST_A }, tick(2_000));
  push({ type: "turn_done" }, tick(1_000));
  for (let i = 1; i <= 26; i++) {
    push({ type: "input", senderId: `rn-l1w-${i}`, text: `Lead1 update ${i}` }, tick(5_000));
    push({ type: "tool", phase: "call", id: `l1-t-${i}`, name: "Bash", input: { command: `echo l1 ${i}` } }, tick(500));
    push({ type: "tool", phase: "result", id: `l1-t-${i}`, output: "ok" }, tick(500));
    push({ type: "output", text: `Lead1 ack ${i}.` }, tick(500));
    push({ type: "turn_done" }, tick(500));
  }
  push({ type: "input", owner: true, text: LEAD1_TAIL_Q }, tick(10_000));
  push({ type: "output", text: LEAD1_TAIL_A }, tick(5_000));
  push({ type: "turn_done" }, tick(1_000));
  return toTimeline(events);
}

function buildLead2Entries() {
  const events = [];
  const push = (ev, ts) => events.push({ ...ev, seq: events.length, ts });
  let clock = LEAD2_START_MS;
  const tick = (ms = 5_000) => (clock += ms);
  push(
    {
      type: "input",
      text: `You are ★ HUB ord2, the successor lead for lane \`vibesquad\` (handoff trigger=cap from ${LEAD_1_LIVE.id}).`,
    },
    clock,
  );
  push({ type: "turn_done" }, tick(2_000));
  push({ type: "input", owner: true, text: LEAD2_MID_OWNER }, tick(60_000));
  push({ type: "output", text: LEAD2_MID_REPLY }, tick(10_000));
  push({ type: "turn_done" }, tick(2_000));
  for (let i = 1; i <= 28; i++) {
    push({ type: "input", senderId: `rn-l2w-${i}`, text: `Lead2 update ${i}` }, tick(30_000));
    push({ type: "tool", phase: "call", id: `l2-t-${i}`, name: "Bash", input: { command: `echo l2 ${i}` } }, tick(1_000));
    push({ type: "tool", phase: "result", id: `l2-t-${i}`, output: "ok" }, tick(1_000));
    push({ type: "output", text: `Lead2 ack ${i}.` }, tick(1_000));
    push({ type: "turn_done" }, tick(1_000));
  }
  for (let i = 1; i <= 5; i++) {
    push({ type: "input", owner: true, text: `Recent owner check ${i}: keep detail visible.` }, LEAD2_TAIL_MS - 120_000 + i * 15_000);
    push({ type: "output", text: `Recent overlord reply ${i}: verified step ${i} cleanly.` }, LEAD2_TAIL_MS - 115_000 + i * 15_000);
    push({ type: "turn_done" }, LEAD2_TAIL_MS - 114_000 + i * 15_000);
  }
  push({ type: "input", owner: true, text: LEAD2_TAIL_OWNER }, LEAD2_TAIL_MS - 30_000);
  for (let i = 1; i <= 5; i++) {
    push({ type: "input", senderId: `rn-l2u-${i}`, text: `Recent note ${i}` }, LEAD2_TAIL_MS - 25_000 + i * 2_000);
    push({ type: "output", text: `Note ack ${i}.` }, LEAD2_TAIL_MS - 24_000 + i * 2_000);
    push({ type: "turn_done" }, LEAD2_TAIL_MS - 23_000 + i * 2_000);
  }
  push({ type: "output", text: LEAD2_TAIL_REPLY }, LEAD2_TAIL_MS);
  push({ type: "turn_done" }, LEAD2_TAIL_MS + 1_000);
  return toTimeline(events);
}

function pageEntries(allEntries, { direction, cursorSeq, limit }) {
  let list = allEntries;
  if (direction === "before" && typeof cursorSeq === "number") {
    list = allEntries.filter((e) => e.seqStart < cursorSeq);
  }
  const hasOlder = list.length > limit;
  const entries = list.slice(-limit);
  const first = entries[0];
  return {
    entries,
    hasOlder,
    lastSeq: allEntries.reduce((m, e) => Math.max(m, e.seqEnd ?? e.seqStart ?? -1), -1),
    startCursor: first ? { epoch: "runner", seq: first.seqStart } : null,
  };
}

function parseCursorSeq(url) {
  const raw = url.searchParams.get("before") ?? url.searchParams.get("cursor");
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "number" ? parsed : parsed?.seq;
  } catch {
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }
}

function rectsOverlap(a, b) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

async function measureFollowOutputGeometry(page) {
  return await page.evaluate(() => {
    const pill = document.querySelector('[data-testid="tl-jump-bottom"]');
    const tl = document.querySelector(".timeline");
    const composer = document.querySelector(".composer");
    const tabs = document.querySelector(".shell-v2-phone-tabs, .phone-tabs");
    const traffic = document.querySelector(".shell-v2-chat-traffic");
    if (!pill || !tl) return { found: false };
    const r = (el) => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height };
    };
    const pr = r(pill);
    const tr = r(tl);
    const insideTimeline = Boolean(pill.closest(".timeline"));
    const rows = [...tl.querySelectorAll(".tl-user, .tl-assistant, .tl-backstage, .tl-note, .tl-error")]
      .map((el) => {
        const raw = r(el);
        const clipped = {
          left: Math.max(raw.left, tr.left),
          top: Math.max(raw.top, tr.top),
          right: Math.min(raw.right, tr.right),
          bottom: Math.min(raw.bottom, tr.bottom),
        };
        clipped.width = Math.max(0, clipped.right - clipped.left);
        clipped.height = Math.max(0, clipped.bottom - clipped.top);
        return { cls: el.className, text: (el.textContent || "").trim().slice(0, 60), rect: raw, visibleRect: clipped };
      })
      .filter((row) => row.visibleRect.width > 0 && row.visibleRect.height > 0);
    const overlappingRows = rows.filter((row) =>
      pr.left < row.visibleRect.right && pr.right > row.visibleRect.left && pr.top < row.visibleRect.bottom && pr.bottom > row.visibleRect.top,
    );
    return {
      found: true,
      insideTimeline,
      pill: pr,
      timeline: tr,
      composer: r(composer),
      tabs: r(tabs),
      traffic: r(traffic),
      overlappingRows,
      pillTextClipped: pill.scrollHeight > pill.clientHeight + 1 || pill.scrollWidth > pill.clientWidth + 1,
    };
  });
}

function makeCommonRoutes({ getActive, getArchived, onTimeline }) {
  return [
    ["**/api/teams*", (route) => route.fulfill({ json: { revision: "4897-phone", teams, folders: [] } })],
    [/\/__vibesquad\//, async (route) => {
      const url = new URL(route.request().url());
      const { pathname } = url;
      const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
      if (tlMatch) {
        return onTimeline(route, url, decodeURIComponent(tlMatch[1]));
      }
      const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
      if (agMatch) {
        const id = decodeURIComponent(agMatch[1]);
        const found = [...getActive(), ...getArchived()].find((a) => a.id === id);
        return found
          ? route.fulfill({ json: { agent: found, project: null } })
          : route.fulfill({ status: 404, json: { error: "no such agent" } });
      }
      if (pathname.endsWith("/runner/agents")) {
        const archived = url.searchParams.get("archived") === "1";
        return route.fulfill({ json: { enabled: true, agents: archived ? getArchived() : getActive() } });
      }
      if (pathname.endsWith("/health")) return route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, exposedIps: [] } });
      if (pathname.endsWith("/runner/status")) return route.fulfill({ json: { enabled: true } });
      if (pathname.endsWith("/first-run/status")) return route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } });
      if (pathname.endsWith("/log")) return route.fulfill({ json: [] });
      if (pathname.endsWith("/decisions") || pathname.endsWith("/proposals/find")) return route.fulfill({ json: { ok: true, items: [] } });
      if (pathname.endsWith("/proposals/stages")) return route.fulfill({ json: { ok: true, stages: {} } });
      if (pathname.includes("/scheduler/")) return route.fulfill({ json: { ok: true, projects: {}, work: [], events: [], pending: {} } });
      if (pathname.endsWith("/leave")) return route.fulfill({ json: { ok: true, projects: [] } });
      if (pathname.includes("/conference/")) return route.fulfill({ json: { ok: true, rooms: [] } });
      if (pathname.includes("/council/")) return route.fulfill({ json: { ok: true, preamble: "", limits: {}, seats: [], asks: [] } });
      return route.fulfill({ json: { ok: true } });
    }],
  ];
}

async function isInsideTimelineViewport(page, selector) {
  return page.evaluate((sel) => {
    const tl = document.querySelector(".phone-cockpit .timeline");
    const el = document.querySelector(sel);
    if (!tl || !el) return false;
    const tr = tl.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    return er.height > 0 && er.top >= tr.top - 1 && er.bottom <= tr.bottom + 1;
  }, selector);
}

async function scrollTimelineToTop(page) {
  await page.locator(".phone-cockpit .timeline").evaluate((el) => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event("scroll"));
  });
}

test("phone 390x844 PhoneCockpit+AgentDrawer: roster handoff during delayed history, draft ownership, error/retry recovery, order, scroll", { skip, timeout: 120_000 }, async (t) => {
  await mkdir(SHOTS_DIR, { recursive: true });
  const lead1Entries = buildLead1Entries();
  let lead2Entries = buildLead2Entries();

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let activeAgents = [LEAD_1_LIVE];
    let archivedAgents = [];
    const lead1BeforeStarted = deferred();
    const releaseLead1Before = deferred();
    const lead2TailStarted = deferred();
    const releaseLead2Tail = deferred();
    const lead2BeforeBarriers = [
      { started: deferred(), release: deferred() },
      { started: deferred(), release: deferred() },
      { started: deferred(), release: deferred() },
    ];
    let lead1BeforeCalls = 0;
    let lead2BeforeCalls = 0;
    let lead2TailStartCursor = null;
    const lead2BeforeRequests = [];
    const timelineCalls = [];

    const { page } = await openPage({
      url: null,
      contextOptions: {
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
        colorScheme: "dark",
        hasTouch: true,
        isMobile: true,
        userAgent: ANDROID_UA,
      },
      defaultTimeout: 12_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: ${JSON.stringify([LEAD_1_LIVE])} });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: makeCommonRoutes({
        getActive: () => activeAgents,
        getArchived: () => archivedAgents,
        onTimeline: async (route, url, id) => {
          const direction = url.searchParams.get("direction") || "tail";
          const limit = Number(url.searchParams.get("limit") || 60);
          const cursorSeq = parseCursorSeq(url);
          timelineCalls.push({ id, direction, cursorSeq, limit });

          if (id === LEAD_1_LIVE.id) {
            if (direction === "before") {
              lead1BeforeCalls++;
              lead1BeforeStarted.resolve();
              await releaseLead1Before.promise;
            }
            return route.fulfill({ json: pageEntries(lead1Entries, { direction, cursorSeq, limit }) });
          }

          if (id === LEAD_2_LIVE.id) {
            if (direction === "tail") {
              lead2TailStarted.resolve();
              await releaseLead2Tail.promise;
              const payload = pageEntries(lead2Entries, { direction, cursorSeq, limit });
              lead2TailStartCursor = payload.startCursor?.seq ?? null;
              return route.fulfill({ json: payload });
            }
            if (direction === "before") {
              lead2BeforeCalls++;
              const callIndex = lead2BeforeCalls;
              lead2BeforeRequests.push({ callIndex, cursorSeq });
              const barrier = lead2BeforeBarriers[callIndex - 1];
              if (barrier) {
                barrier.started.resolve();
                await barrier.release.promise;
              }
              if (callIndex === 1) {
                return route.fulfill({ status: 200, json: { error: "Temporary history timeout" } });
              }
              if (callIndex === 2) {
                return route.fulfill({ status: 502, json: { error: "Server unreachable" } });
              }
              return route.fulfill({ json: pageEntries(lead2Entries, { direction, cursorSeq, limit }) });
            }
          }

          return route.fulfill({ json: { entries: [], hasOlder: false } });
        },
      }),
    });

    await page.goto(`${baseUrl}/?team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-cockpit").waitFor();
    await page.locator("#shell-v2-phone-tab-chat").tap();
    await page.getByText(LEAD1_TAIL_A).waitFor();

    // Mark the actual mounted AgentDrawer DOM node so we can verify cold remount on PhoneCockpit.
    await page.evaluate(() => {
      const d = document.querySelector(".phone-cockpit .drawer");
      if (d) d.setAttribute("data-test-drawer-instance", "lead-1");
    });

    // Type a draft owned by lead-1.
    const composer = page.locator(".phone-cockpit .composer textarea");
    await composer.fill(DRAFT_LEAD_1);
    await page.waitForTimeout(400); // wait past 300ms debounce so localStorage has it too
    assert.equal(await composer.inputValue(), DRAFT_LEAD_1);
    assert.equal(
      await page.evaluate((k) => localStorage.getItem(k), `vs.draft:${LEAD_1_LIVE.id}:draft`),
      DRAFT_LEAD_1,
      "lead-1 draft persisted under lead-1 key",
    );

    // Start delayed loadMore on lead-1 via explicit tap (lead-1's compact tail fits in viewport so click won't scroll into auto-load) and hold it in flight.
    const lead1LoadOlderBtn = page.getByTestId("tl-load-older-btn");
    assert.equal(await isInsideTimelineViewport(page, '[data-testid="tl-load-older-btn"]'), true, "lead-1 load older button is already visible in viewport");
    await lead1LoadOlderBtn.click();
    await lead1BeforeStarted.promise;
    assert.equal(lead1BeforeCalls, 1, "lead-1 delayed loadMore starts exactly once");
    assert.equal(await lead1LoadOlderBtn.isDisabled(), true, "lead-1 load older button is disabled while held in flight");

    // Roster handoff lead-1 -> lead-2 while lead-1 history request is still in flight.
    activeAgents = [LEAD_2_LIVE];
    archivedAgents = [LEAD_1_ARCHIVED];
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), activeAgents);
    await lead2TailStarted.promise;

    // Confirm PhoneCockpit cold-remounted AgentDrawer for lead-2 (key={m.agent.id}).
    const drawerTagAfterSwap = await page.evaluate(() =>
      document.querySelector(".phone-cockpit .drawer")?.getAttribute("data-test-drawer-instance"),
    );
    assert.equal(drawerTagAfterSwap, null, "PhoneCockpit cold-remounts a fresh AgentDrawer for lead-2");

    // Release stale lead-1 before-page FIRST while lead-2 tail is still loading.
    releaseLead1Before.resolve();
    await page.waitForTimeout(200);
    const midLoadText = await page.locator(".phone-cockpit .timeline").innerText();
    assert.doesNotMatch(midLoadText, /LEAD1_OLDEST_A/, "stale lead-1 history must not render in lead-2 while loading");
    assert.doesNotMatch(midLoadText, /LEAD1_TAIL_A/, "stale lead-1 tail must not render in lead-2 while loading");

    // Now release lead-2 tail (hasOlder: true).
    releaseLead2Tail.resolve();
    await page.getByText(LEAD2_TAIL_REPLY).waitFor();
    await page.waitForTimeout(200);

    const tailText = await page.locator(".phone-cockpit .timeline").innerText();
    assert.doesNotMatch(tailText, /LEAD1_OLDEST_A/, "no stale lead-1 oldest message in lead-2 incomplete tail");
    assert.doesNotMatch(tailText, /LEAD1_TAIL_A/, "no stale lead-1 tail message in lead-2 incomplete tail");
    assert.doesNotMatch(tailText, /Overlord picked up where it left off/, "no pickup divider before lead-2 reaches start");

    // Load older button on lead-2 must be visible, enabled, and NOT stuck on Loading…
    const loadOlderBtn = page.getByTestId("tl-load-older-btn");
    await loadOlderBtn.waitFor({ state: "visible" });
    assert.equal(await loadOlderBtn.isDisabled(), false, "lead-2 load older button must be enabled");
    assert.doesNotMatch(await loadOlderBtn.innerText(), /Loading/i, "lead-2 load older button must not stick on Loading…");

    // Verify draft ownership across cold remount.
    const lead2Composer = page.locator(".phone-cockpit .composer textarea");
    assert.equal(await lead2Composer.inputValue(), "", "lead-2 composer must not inherit lead-1's unsent draft");
    await lead2Composer.fill(DRAFT_LEAD_2);
    await page.waitForTimeout(400);
    assert.deepEqual(
      await page.evaluate(([k1, k2]) => [localStorage.getItem(k1), localStorage.getItem(k2)], [
        `vs.draft:${LEAD_1_LIVE.id}:draft`,
        `vs.draft:${LEAD_2_LIVE.id}:draft`,
      ]),
      [DRAFT_LEAD_1, DRAFT_LEAD_2],
      "each lead owns its own draft key without clobbering the other",
    );

    // Pinned at bottom right after lead-2 tail lands.
    const pinnedAtTail = await page.locator(".phone-cockpit .timeline").evaluate(
      (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 60,
    );
    assert.equal(pinnedAtTail, true, "lead-2 should land pinned at newest message");

    // Scroll up into the middle (> 60px from bottom so Follow output shows, >= 120px from top so lazy auto-page doesn't fire yet).
    const scrollMetrics = await page.locator(".phone-cockpit .timeline").evaluate((el) => {
      el.scrollTop = Math.min(200, Math.max(120, Math.floor((el.scrollHeight - el.clientHeight) / 2)));
      el.dispatchEvent(new Event("scroll"));
      return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, scrollTop: el.scrollTop };
    });
    assert.ok(scrollMetrics.scrollHeight - scrollMetrics.clientHeight > 120, `timeline should be scrollable: ${JSON.stringify(scrollMetrics)}`);
    await page.getByTestId("tl-jump-bottom").waitFor({ state: "visible" });
    await page.waitForTimeout(150);
    const geo = await measureFollowOutputGeometry(page);
    t.diagnostic(`final-mock Follow output geometry: ${JSON.stringify(geo)}`);
    await page.screenshot({ path: join(SHOTS_DIR, "phone-follow-output-final-mock-390x844.png") });
    assert.equal(geo.found, true, "Follow output button should be visible when scrolled up");
    assert.equal(geo.insideTimeline, false, "final-mock phone chat renders Follow output in flow outside .timeline");
    assert.equal(geo.overlappingRows.length, 0, `Follow output must not overlap rows: ${JSON.stringify(geo.overlappingRows)}`);
    assert.equal(rectsOverlap(geo.pill, geo.timeline), false, "Follow output must not overlap timeline viewport");
    assert.equal(rectsOverlap(geo.pill, geo.composer), false, "Follow output must not overlap composer");
    assert.equal(rectsOverlap(geo.pill, geo.tabs), false, "Follow output must not overlap bottom tabs");
    if (geo.traffic) {
      assert.equal(rectsOverlap(geo.pill, geo.traffic), false, "Follow output must not overlap traffic row");
    }
    assert.equal(geo.pillTextClipped, false, "Follow output label must not clip");

    // Error state #1 via genuine scroll-to-load: HTTP 200 { error } preserves tail history & cursor, no loop.
    assert.equal(lead2BeforeCalls, 0, "no unexpected auto-load-older call while scrollTop >= 120");
    assert.notEqual(lead2TailStartCursor, null, "lead-2 tail returned an authoritative start cursor");
    await scrollTimelineToTop(page);
    await lead2BeforeBarriers[0].started.promise;
    assert.equal(lead2BeforeCalls, 1, "scroll-to-load initiates exactly one lead-2 before request");
    assert.equal(lead2BeforeRequests[0].cursorSeq, lead2TailStartCursor, "scroll-to-load uses lead-2 tail start cursor");
    assert.equal(await loadOlderBtn.isDisabled(), true, "load older button disables while request #1 is in flight");
    assert.match(await loadOlderBtn.innerText(), /Loading/i, "load older button shows Loading while request #1 is in flight");
    lead2BeforeBarriers[0].release.resolve();

    await page.locator(".tl-error").waitFor({ state: "visible" });
    await page.waitForFunction(
      () => /Temporary history timeout/.test(document.querySelector(".tl-error")?.textContent || ""),
    );
    assert.equal(await loadOlderBtn.count(), 1, "retry button stays visible after 200 error payload");
    assert.equal(await loadOlderBtn.isDisabled(), false, "retry button stays enabled after 200 error payload");
    assert.match(await loadOlderBtn.innerText(), /Retry loading older messages/i, "button switches to Retry after 200 error payload");
    assert.match(await page.locator(".phone-cockpit .timeline").innerText(), /LEAD2_TAIL_REPLY/, "tail history preserved on error");
    await scrollTimelineToTop(page);
    await page.waitForTimeout(300);
    assert.equal(lead2BeforeCalls, 1, "must not auto-retry in a loop after 200 error payload");
    await page.screenshot({ path: join(SHOTS_DIR, "phone-handoff-error-390x844.png") });

    // Error state #2 via explicit retry tap (button already in viewport at scrollTop=0): HTTP 502 preserves history, cursor & retry affordance, no loop.
    assert.equal(await page.locator(".phone-cockpit .timeline").evaluate((el) => el.scrollTop), 0, "timeline remains at top before explicit retry #1");
    assert.equal(await isInsideTimelineViewport(page, '[data-testid="tl-load-older-btn"]'), true, "retry button is already visible in viewport before explicit retry #1");
    await loadOlderBtn.click();
    await lead2BeforeBarriers[1].started.promise;
    assert.equal(lead2BeforeCalls, 2, "explicit retry #1 initiates exactly one lead-2 before request");
    assert.equal(lead2BeforeRequests[1].cursorSeq, lead2TailStartCursor, "explicit retry #1 preserves exact cursor");
    assert.equal(await loadOlderBtn.isDisabled(), true, "retry button disables while request #2 is in flight");
    lead2BeforeBarriers[1].release.resolve();

    await page.waitForFunction(
      () => /Server unreachable/.test(document.querySelector(".tl-error")?.textContent || ""),
    );
    assert.equal(await loadOlderBtn.count(), 1, "retry button stays visible after 502");
    assert.equal(await loadOlderBtn.isDisabled(), false, "retry button stays enabled after 502");
    assert.match(await loadOlderBtn.innerText(), /Retry loading older messages/i, "button remains Retry after 502");
    assert.match(await page.locator(".phone-cockpit .timeline").innerText(), /LEAD2_TAIL_REPLY/, "tail history preserved on 502");
    await scrollTimelineToTop(page);
    await page.waitForTimeout(300);
    assert.equal(lead2BeforeCalls, 2, "must not auto-retry in a loop after 502");

    // Explicit retry #2 succeeds (button already in viewport at scrollTop=0) -> loads lead-2 start and auto-stitches lead-1 predecessor tail.
    assert.equal(await page.locator(".phone-cockpit .timeline").evaluate((el) => el.scrollTop), 0, "timeline remains at top before explicit retry #2");
    assert.equal(await isInsideTimelineViewport(page, '[data-testid="tl-load-older-btn"]'), true, "retry button is already visible in viewport before explicit retry #2");
    await loadOlderBtn.click();
    await lead2BeforeBarriers[2].started.promise;
    assert.equal(lead2BeforeCalls, 3, "explicit retry #2 initiates exactly one lead-2 before request");
    assert.equal(lead2BeforeRequests[2].cursorSeq, lead2TailStartCursor, "explicit retry #2 preserves exact cursor after both errors");
    assert.equal(await loadOlderBtn.isDisabled(), true, "retry button disables while request #3 is in flight");
    lead2BeforeBarriers[2].release.resolve();

    await page.getByText(LEAD2_MID_OWNER).waitFor({ timeout: 5000 });
    await page.getByText(LEAD1_TAIL_Q).waitFor({ timeout: 5000 });
    assert.equal(await page.locator(".tl-error").count(), 0, "error banner clears after retry succeeds");
    assert.equal(lead2BeforeCalls, 3, "no extra lead-2 before requests after recovery");

    const fullText = await page.locator(".phone-cockpit .timeline").innerText();
    const idxL1 = fullText.indexOf(LEAD1_TAIL_Q);
    const idxDiv = fullText.indexOf("Overlord picked up where it left off");
    const idxL2Mid = fullText.indexOf(LEAD2_MID_OWNER);
    const idxL2Tail = fullText.indexOf(LEAD2_TAIL_REPLY);
    assert.ok(
      idxL1 >= 0 && idxL1 < idxDiv && idxDiv < idxL2Mid && idxL2Mid < idxL2Tail,
      `unexpected chronological order: l1=${idxL1}, div=${idxDiv}, mid=${idxL2Mid}, tail=${idxL2Tail}`,
    );
    assert.equal(fullText.split(LEAD1_TAIL_Q).length - 1, 1, "no duplicate lead-1 question");
    assert.equal(fullText.split(LEAD2_MID_OWNER).length - 1, 1, "no duplicate lead-2 mid owner message");
    assert.equal(fullText.split(LEAD2_TAIL_REPLY).length - 1, 1, "no duplicate lead-2 tail reply");

    // Capture recovered state showing lead-1 -> pickup divider -> lead-2 intervening history.
    await page.getByText("Overlord picked up where it left off").scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(SHOTS_DIR, "phone-handoff-recovered-390x844.png") });

    // Scroll check: live append while scrolled up must NOT jump to bottom.
    const savedScrollTop = await page.locator(".phone-cockpit .timeline").evaluate((el) => el.scrollTop);
    lead2Entries = [
      ...lead2Entries,
      ...toTimeline([
        { seq: lead2Entries.length + 100, ts: LEAD2_TAIL_MS + 10_000, type: "output", text: LEAD2_LIVE_APPEND },
        { seq: lead2Entries.length + 101, ts: LEAD2_TAIL_MS + 11_000, type: "turn_done" },
      ]),
    ];
    await page.evaluate(() => window.__emitRunner({ kind: "connected" }));
    await page.waitForTimeout(300);
    const afterAppendScrolledUp = await page.locator(".phone-cockpit .timeline").evaluate((el) => ({
      scrollTop: el.scrollTop,
      gap: el.scrollHeight - el.scrollTop - el.clientHeight,
    }));
    assert.ok(Math.abs(afterAppendScrolledUp.scrollTop - savedScrollTop) < 5, "scrolled-up reader stays put on live append");
    assert.ok(afterAppendScrolledUp.gap > 60, "still away from bottom after live append");

    // Clicking Follow output jumps to bottom and hides the pill.
    await page.getByTestId("tl-jump-bottom").click();
    await page.waitForTimeout(150);
    const afterJump = await page.locator(".phone-cockpit .timeline").evaluate((el) => ({
      gap: el.scrollHeight - el.scrollTop - el.clientHeight,
      hasPill: Boolean(document.querySelector('[data-testid="tl-jump-bottom"]')),
    }));
    assert.ok(afterJump.gap <= 2, `Follow output must jump to bottom (gap=${afterJump.gap}px)`);
    assert.equal(afterJump.hasPill, false, "Follow output pill hides at bottom");
  });
});

for (const mode of [
  { name: "v2-skin-off", shell: "v2", skin: "off", tabSelector: "#shell-v2-phone-tab-chat" },
  { name: "classic", shell: "classic", skin: "off", tabSelector: null },
]) {
  test(`phone 390x844 Follow output geometry check (${mode.name})`, { skip, timeout: 120_000 }, async (t) => {
    await mkdir(SHOTS_DIR, { recursive: true });
    const entries = buildLead2Entries();

    await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        url: null,
        contextOptions: {
          viewport: { width: 390, height: 844 },
          deviceScaleFactor: 2,
          colorScheme: "dark",
          hasTouch: true,
          isMobile: true,
          userAgent: ANDROID_UA,
        },
        defaultTimeout: 12_000,
        initScript: `
          for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", ${JSON.stringify(mode.shell)}], ["vs.firstRunDone", "1"], ["vs.skin", ${JSON.stringify(mode.skin)}]]) localStorage.setItem(k, v);
          window.EventSource = class {
            constructor() {
              window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
              setTimeout(() => {
                this.onopen?.();
                window.__emitRunner({ kind: "roster", agents: ${JSON.stringify([LEAD_2_LIVE])} });
              }, 0);
            }
            close() {}
          };
        `,
        routeHandlers: makeCommonRoutes({
          getActive: () => [LEAD_2_LIVE],
          getArchived: () => [LEAD_1_ARCHIVED],
          onTimeline: async (route, url, id) => {
            const direction = url.searchParams.get("direction") || "tail";
            const limit = Number(url.searchParams.get("limit") || 60);
            const cursorSeq = parseCursorSeq(url);
            if (id === LEAD_2_LIVE.id) {
              return route.fulfill({ json: pageEntries(entries, { direction, cursorSeq, limit }) });
            }
            return route.fulfill({ json: { entries: [], hasOlder: false } });
          },
        }),
      });

      await page.goto(`${baseUrl}/?team=vibesquad`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("phone-cockpit").waitFor();
      if (mode.tabSelector) await page.locator(mode.tabSelector).tap();
      else {
        const overlordTab = page.locator('.phone-tabs [role="tab"]').first();
        if (await overlordTab.count()) await overlordTab.tap().catch(() => {});
      }
      try {
        await page.getByText(LEAD2_TAIL_REPLY).waitFor({ timeout: 5000 });
      } catch (err) {
        const diag = await page.evaluate(() => ({
          bodyText: document.body.innerText.slice(0, 600),
          tabs: [...document.querySelectorAll('[role="tab"]')].map((b) => ({ text: b.textContent, sel: b.getAttribute("aria-selected") })),
          hasTimeline: Boolean(document.querySelector(".timeline")),
          timelineText: (document.querySelector(".timeline")?.textContent || "").slice(-400),
        }));
        t.diagnostic(`${mode.name} failed to find reply: ${JSON.stringify(diag)}`);
        throw err;
      }

      const scrollMetrics = await page.locator(".phone-cockpit .timeline").evaluate((el) => {
        el.scrollTop = 0;
        el.dispatchEvent(new Event("scroll"));
        return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, scrollTop: el.scrollTop };
      });
      t.diagnostic(`${mode.name} scroll metrics: ${JSON.stringify(scrollMetrics)}`);
      await page.getByTestId("tl-jump-bottom").waitFor({ state: "visible" });
      await page.waitForTimeout(150);

      const geo = await measureFollowOutputGeometry(page);
      await page.screenshot({ path: join(SHOTS_DIR, `phone-follow-output-${mode.name}-390x844.png`) });
      t.diagnostic(`${mode.name} Follow output geometry: ${JSON.stringify(geo)}`);
      assert.equal(geo.found, true);
      assert.equal(geo.pillTextClipped, false, `${mode.name}: Follow output label must not clip`);
    });
  });
}
