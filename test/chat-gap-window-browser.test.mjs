import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const SHOT_DIR = process.env.VS_TEST_CHAT_GAP_SHOTS || path.join(os.tmpdir(), "hub-newlook-chat");

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const OVERLORD = "rn-overlord";
const SECOND_AGENT = "rn-worker-2";
const agents = [
  { id: OVERLORD, title: "Overlord", status: "idle", model: "claude-opus-5-6", cwd: "/workspace/VibeSquad", provider: "claude", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" } },
  { id: SECOND_AGENT, title: "Second", status: "idle", model: "claude-opus-5-6", cwd: "/workspace/VibeSquad", provider: "claude", labels: { team: "vibesquad", lane: "bug", role: "lead" } },
];
const teams = [{
  id: "vibesquad",
  name: "VibeSquad",
  color: "#9b72e8",
  paths: ["VibeSquad"],
  lanes: [
    { id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] },
    { id: "bug", name: "Bug", paths: ["VibeSquad"] },
  ],
}];

// Build N distinct alternating messages so order, duplicates, and skipped rows are unambiguous.
function makeMessages(total) {
  const events = [];
  let seq = 0;
  for (let i = 0; i < total; i++) {
    const isUser = i % 2 === 0;
    events.push({
      seq: seq++,
      ts: Date.parse("2026-12-24T00:00:00Z") + i * 1000,
      type: isUser ? "input" : "output",
      ...(isUser ? { owner: true } : {}),
      text: `MSG_${String(i).padStart(4, "0")}_${isUser ? "Q" : "A"} unique body for row ${i}`,
    });
    if (!isUser) {
      events.push({ seq: seq++, ts: Date.parse("2026-12-24T00:00:00Z") + i * 1000 + 500, type: "turn_done" });
    }
  }
  return toTimeline(events);
}

function pageFor(all, urlStr) {
  const url = new URL(urlStr);
  const direction = url.searchParams.get("direction") || "tail";
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 60)));
  const cursorRaw = url.searchParams.get("cursor");
  let beforeSeq = null;
  if (direction === "before" && cursorRaw) {
    try {
      const parsed = JSON.parse(cursorRaw);
      if (typeof parsed === "number" && Number.isFinite(parsed)) beforeSeq = parsed;
      else if (typeof parsed?.seq === "number") beforeSeq = parsed.seq;
    } catch {
      const n = Number(cursorRaw);
      if (Number.isFinite(n)) beforeSeq = n;
    }
  }
  const eligible = beforeSeq == null ? all : all.filter((e) => (e.seqStart ?? 0) < beforeSeq);
  const slice = eligible.slice(Math.max(0, eligible.length - limit));
  const first = slice[0];
  return {
    entries: slice,
    hasOlder: eligible.length > slice.length,
    startCursor: first ? { epoch: "runner", seq: first.seqStart } : null,
  };
}

const session = (t, fn) => withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, fn);

test("idea-3674: falling >300 rows behind keeps loaded rows, marks gap, fills cleanly without duplicates or scroll jump", { skip }, async (t) => {
  await session(t, async ({ openPage, baseUrl }) => {
    let all = makeMessages(160);
    let failNextBefore = false;
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.__sseSources = [];
        window.EventSource = class {
          constructor(url) {
            this.url = url;
            window.__sseSources.push(this);
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: ${JSON.stringify(JSON.stringify({ kind: "roster", agents }))} });
            }, 0);
          }
          close() {}
        };`,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\//, (route) => {
          const reqUrl = route.request().url();
          const { pathname, searchParams } = new URL(reqUrl);
          if (pathname.endsWith("/timeline")) {
            if (failNextBefore && searchParams.get("direction") === "before") {
              failNextBefore = false;
              return route.fulfill({ status: 500, json: { error: "simulated fetch failure" } });
            }
            if (pathname.includes(SECOND_AGENT)) return route.fulfill({ json: pageFor(makeMessages(6), reqUrl) });
            return route.fulfill({ json: pageFor(all, reqUrl) });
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
          return route.fulfill({ json: { ok: true } });
        }],
      ],
    });

    await page.goto(`${baseUrl}/?team=vibesquad`);
    const chat = page.locator("#shell-v2-overlord-chat");
    const list = chat.locator(".timeline");
    await chat.getByText("MSG_0159_A").waitFor({ state: "visible" });

    // Scroll up to read an older message around MSG_0110_Q (not pinned to bottom).
    const anchor = chat.getByText("MSG_0110_Q");
    await anchor.scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    const measureAnchor = async () => {
      const box = await list.boundingBox();
      const loc = chat.getByText("MSG_0110_Q");
      const aBox = (await loc.count()) ? await loc.first().boundingBox() : null;
      const scrollTop = await list.evaluate((el) => el.scrollTop);
      return {
        scrollTop,
        anchorTop: box && aBox ? Math.round(aBox.y - box.y) : null,
      };
    };
    const beforeScroll = await measureAnchor();
    assert.ok(beforeScroll.anchorTop !== null, "anchor row must be present before gap");

    // Server advances by 420 new messages (total 580: seq 0..579). That exceeds 60 + 5*60 = 360 rows!
    all = makeMessages(580);

    // Emit a runner status transition to trigger a tail refetch in the active tab (same path as waking a background tab).
    const updatedAgents = agents.map((a) => (a.id === OVERLORD ? { ...a, status: "running" } : a));
    await page.evaluate((payload) => {
      for (const es of window.__sseSources) {
        es.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: payload }) });
      }
    }, updatedAgents);
    await chat.getByText("MSG_0579_A").waitFor({ state: "attached", timeout: 10_000 });
    await page.waitForTimeout(200);

    // 1. Previously loaded rows MUST still be present (not wiped out!).
    assert.equal(await chat.getByText("MSG_0110_Q").count(), 1, "loaded older row MSG_0110_Q must stay in DOM");

    // 2. Gap banner MUST be visible with a button to fill the gap.
    const banner = chat.getByTestId("tl-gap-banner");
    await banner.waitFor({ state: "attached" });
    const fillBtn = chat.getByTestId("tl-gap-fill-btn");
    assert.equal(await fillBtn.count(), 1, "gap fill button must be rendered");

    // 3. Scroll position of MSG_0110_Q MUST NOT jump!
    const afterGapScroll = await measureAnchor();
    assert.ok(afterGapScroll.anchorTop !== null, "anchor row still mounted");
    assert.ok(Math.abs(afterGapScroll.anchorTop - beforeScroll.anchorTop) <= 4,
      `scroll jumped on gap: before=${JSON.stringify(beforeScroll)}, after=${JSON.stringify(afterGapScroll)}`);

    // Save gap banner screenshot while scrolled to show it clearly.
    await banner.scrollIntoViewIfNeeded();
    await page.waitForTimeout(100);
    assert.equal(await banner.isVisible(), true, "gap banner must be visible");
    assert.equal(await fillBtn.isVisible(), true, "gap fill button must be visible");
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    await chat.screenshot({ path: path.join(SHOT_DIR, "gap-banner.png") });

    // 4. Live message arriving while gap exists goes into post-gap tail, keeping older rows & banner.
    all = makeMessages(582);
    await page.evaluate((id) => {
      for (const es of window.__sseSources) {
        es.onmessage?.({ data: JSON.stringify({ kind: "timeline", agentId: id, seq: 872, type: "output" }) });
      }
    }, OVERLORD);
    await chat.getByText("MSG_0581_A").waitFor({ state: "attached", timeout: 10_000 });
    assert.equal(await chat.getByText("MSG_0110_Q").count(), 1, "older row preserved after live update during gap");
    assert.equal(await banner.count(), 1, "gap banner stays after live update during gap");

    // 5. Filter being on (Errors) hides normal messages while keeping the gap banner visible.
    await chat.locator(".timeline").click();
    await page.keyboard.press("Control+f");
    const errChip = chat.getByTestId("tl-filter-errors");
    await errChip.waitFor({ state: "visible", timeout: 5_000 });
    await errChip.click();
    assert.equal(await chat.getByText("MSG_0110_Q").count(), 0, "Errors filter hides normal message rows");
    assert.equal(await banner.count(), 1, "gap banner stays visible when Errors filter is on");
    assert.equal(await fillBtn.isVisible(), true, "gap fill button stays visible when Errors filter is on");
    await chat.getByTestId("tl-filter-all").click();
    assert.equal(await chat.getByText("MSG_0110_Q").count(), 1, "switching back to All restores rows");

    // 6. Failed fill keeps the banner and button, shows error, and retry succeeds.
    failNextBefore = true;
    await fillBtn.click();
    await chat.locator(".tl-gap-err").waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await banner.count(), 1, "gap banner stays on failed fill");
    assert.equal(await fillBtn.isEnabled(), true, "retry button stays enabled on failed fill");

    // 7. Fill the gap by clicking Load missed messages until the gap closes.
    for (let i = 0; i < 12; i++) {
      if ((await banner.count()) === 0) break;
      await fillBtn.click();
      await page.waitForTimeout(150);
    }
    assert.equal(await banner.count(), 0, "gap banner must disappear once bridged");

    // 8. No duplicates, strictly increasing order, all messages between 100 and 581 present.
    const ids = await list.evaluate((el) => {
      const matches = [...el.innerText.matchAll(/MSG_(\d{4})_[QA]/g)].map((m) => Number(m[1]));
      return matches;
    });
    assert.equal(ids.length, new Set(ids).size, "no duplicate messages after filling gap");
    for (let i = 1; i < ids.length; i++) {
      assert.ok(ids[i] > ids[i - 1], `out of order at index ${i}: ${ids[i - 1]} before ${ids[i]}`);
    }
    assert.ok(ids.includes(110), "older row 110 still present");
    assert.ok(ids.includes(200), "bridged row 200 present");
    assert.ok(ids.includes(581), "newest row 581 present");
  });
});

test("idea-3674: switching agents clears gap banner and never leaks gap state", { skip }, async (t) => {
  await session(t, async ({ openPage, baseUrl }) => {
    let all = makeMessages(160);
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.__sseSources = [];
        window.EventSource = class {
          constructor(url) {
            this.url = url;
            window.__sseSources.push(this);
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: ${JSON.stringify(JSON.stringify({ kind: "roster", agents }))} });
            }, 0);
          }
          close() {}
        };`,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\//, (route) => {
          const reqUrl = route.request().url();
          const { pathname } = new URL(reqUrl);
          if (pathname.endsWith("/timeline")) {
            if (pathname.includes(SECOND_AGENT)) return route.fulfill({ json: pageFor(makeMessages(6), reqUrl) });
            return route.fulfill({ json: pageFor(all, reqUrl) });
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
          return route.fulfill({ json: { ok: true } });
        }],
      ],
    });

    await page.goto(`${baseUrl}/?team=vibesquad`);
    const chat = page.locator("#shell-v2-overlord-chat");
    await chat.getByText("MSG_0159_A").waitFor({ state: "visible" });
    await chat.getByText("MSG_0110_Q").scrollIntoViewIfNeeded();
    all = makeMessages(580);
    await page.evaluate((payload) => {
      for (const es of window.__sseSources) {
        es.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: payload }) });
      }
    }, agents.map((a) => (a.id === OVERLORD ? { ...a, status: "running" } : a)));
    await chat.getByTestId("tl-gap-banner").waitFor({ state: "attached", timeout: 10_000 });

    // Switch to another lane/agent via navigation.
    await page.goto(`${baseUrl}/?team=vibesquad&lane=bug`);
    await page.waitForTimeout(300);
    assert.equal(await chat.getByTestId("tl-gap-banner").count(), 0, "gap banner must not leak across agent switch");
  });
});

test("idea-3674: memory stays bounded when falling far behind (>1300 rows)", { skip }, async (t) => {
  await session(t, async ({ openPage, baseUrl }) => {
    let all = makeMessages(160);
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.__sseSources = [];
        window.EventSource = class {
          constructor(url) {
            this.url = url;
            window.__sseSources.push(this);
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: ${JSON.stringify(JSON.stringify({ kind: "roster", agents }))} });
            }, 0);
          }
          close() {}
        };`,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\//, (route) => {
          const reqUrl = route.request().url();
          const { pathname } = new URL(reqUrl);
          if (pathname.endsWith("/timeline")) return route.fulfill({ json: pageFor(all, reqUrl) });
          if (pathname.endsWith("/health")) return route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, exposedIps: [] } });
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

    await page.goto(`${baseUrl}/?team=vibesquad`);
    const chat = page.locator("#shell-v2-overlord-chat");
    const list = chat.locator(".timeline");
    await chat.getByText("MSG_0159_A").waitFor({ state: "visible" });
    await chat.getByText("MSG_0110_Q").scrollIntoViewIfNeeded();

    // Jump 1400 rows ahead, then 600 more.
    for (const total of [1560, 2160]) {
      all = makeMessages(total);
      await page.evaluate((payload) => {
        for (const es of window.__sseSources) {
          es.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: payload }) });
        }
      }, agents.map((a) => (a.id === OVERLORD ? { ...a, status: total === 1560 ? "running" : "idle" } : a)));
      await chat.getByText(`MSG_${String(total - 1).padStart(4, "0")}_A`).waitFor({ state: "attached", timeout: 10_000 });
      await page.waitForTimeout(150);
    }

    const msgCount = await list.evaluate((el) => [...el.innerText.matchAll(/MSG_(\d{4})_[QA]/g)].length);
    assert.ok(msgCount <= 1200, `expected <=1200 loaded messages, got ${msgCount}`);
    assert.equal(await chat.getByTestId("tl-gap-banner").count(), 1, "gap banner remains visible");
    assert.equal(await chat.getByText("MSG_0110_Q").count(), 1, "older row still preserved");
    assert.equal(await chat.getByTestId("tl-load-older-btn").count(), 1, "load older remains available");
  });
});

// ─── idea-3684: drop stale fillGap results when gap moves, agent switches, or lead hands off ───

function makePrefixedMessages(total, prefix) {
  const events = [];
  let seq = 0;
  for (let i = 0; i < total; i++) {
    const isUser = i % 2 === 0;
    events.push({
      seq: seq++,
      ts: Date.parse("2026-12-24T00:00:00Z") + i * 1000,
      type: isUser ? "input" : "output",
      ...(isUser ? { owner: true } : {}),
      text: `${prefix}${String(i).padStart(4, "0")}_${isUser ? "Q" : "A"} unique body for row ${i}`,
    });
    if (!isUser) {
      events.push({ seq: seq++, ts: Date.parse("2026-12-24T00:00:00Z") + i * 1000 + 500, type: "turn_done" });
    }
  }
  return toTimeline(events);
}

function makeDeferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function commonRoutes(route, pathname) {
  if (pathname.endsWith("/health")) return route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, exposedIps: [] } });
  if (pathname.endsWith("/runner/status")) return route.fulfill({ json: { enabled: true } });
  if (pathname.endsWith("/first-run/status")) return route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } });
  if (pathname.endsWith("/log")) return route.fulfill({ json: [] });
  if (pathname.endsWith("/decisions") || pathname.endsWith("/proposals/find")) return route.fulfill({ json: { ok: true, items: [] } });
  if (pathname.endsWith("/proposals/stages")) return route.fulfill({ json: { ok: true, stages: {} } });
  if (pathname.includes("/scheduler/")) return route.fulfill({ json: { ok: true, projects: {}, work: [], events: [], pending: {} } });
  if (pathname.endsWith("/leave")) return route.fulfill({ json: { ok: true, projects: [] } });
  if (pathname.includes("/conference/")) return route.fulfill({ json: { ok: true, rooms: [] } });
  return route.fulfill({ json: { ok: true } });
}

test("idea-3684: fill in flight is dropped when live rows trim the gap front, then retry closes gap cleanly", { skip }, async (t) => {
  await session(t, async ({ openPage, baseUrl }) => {
    let all = makeMessages(160);
    let holdNextBefore = false;
    const heldCaptured = makeDeferred();
    const releaseHeld = makeDeferred();
    let heldPayload = null;
    const beforeCursors = [];

    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.__sseSources = [];
        window.EventSource = class {
          constructor(url) {
            this.url = url;
            window.__sseSources.push(this);
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: ${JSON.stringify(JSON.stringify({ kind: "roster", agents }))} });
            }, 0);
          }
          close() {}
        };`,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const reqUrl = route.request().url();
          const { pathname, searchParams } = new URL(reqUrl);
          if (pathname.endsWith("/timeline")) {
            const direction = searchParams.get("direction") || "tail";
            if (direction === "before") {
              beforeCursors.push(searchParams.get("cursor"));
              if (holdNextBefore) {
                holdNextBefore = false;
                heldPayload = pageFor(all, reqUrl);
                heldCaptured.resolve();
                await releaseHeld.promise;
                await route.fulfill({ json: heldPayload }).catch(() => {});
                return;
              }
            }
            return route.fulfill({ json: pageFor(all, reqUrl) });
          }
          return commonRoutes(route, pathname);
        }],
      ],
    });

    try {
      await page.goto(`${baseUrl}/?team=vibesquad`);
      const chat = page.locator("#shell-v2-overlord-chat");
      const list = chat.locator(".timeline");
      await chat.getByText("MSG_0159_A").waitFor({ state: "visible" });
      await chat.getByText("MSG_0110_Q").scrollIntoViewIfNeeded();

      // Advance server 420 rows so auto-bridge caps gap tail at MAX_GAP_TAIL_ENTRIES (360: 220..579).
      all = makeMessages(580);
      await page.evaluate((payload) => {
        for (const es of window.__sseSources) {
          es.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: payload }) });
        }
      }, agents.map((a) => (a.id === OVERLORD ? { ...a, status: "running" } : a)));
      await chat.getByText("MSG_0579_A").waitFor({ state: "attached", timeout: 10_000 });
      const banner = chat.getByTestId("tl-gap-banner");
      await banner.waitFor({ state: "attached", timeout: 10_000 });
      await banner.scrollIntoViewIfNeeded();
      await chat.getByText("MSG_0220_Q").waitFor({ state: "attached", timeout: 10_000 });

      // Start fillGap and hold its response (covering 160..219, before 220).
      holdNextBefore = true;
      const fillBtn = chat.getByTestId("tl-gap-fill-btn");
      await fillBtn.click();
      await heldCaptured.promise;
      assert.equal(await fillBtn.isDisabled(), true, "fill button shows loading while request is held");

      // While fillGap is in flight, 10 new live rows arrive (580..589), trimming 220..229 from gap front.
      all = makeMessages(590);
      await page.evaluate((payload) => {
        for (const es of window.__sseSources) {
          es.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: payload }) });
        }
      }, agents.map((a) => (a.id === OVERLORD ? { ...a, status: "idle" } : a)));
      await chat.getByText("MSG_0589_A").waitFor({ state: "attached", timeout: 10_000 });
      await page.waitForTimeout(150);
      assert.equal(await chat.getByText("MSG_0220_Q").count(), 0, "front of gap tail was trimmed by live rows");

      // Release the late fillGap response (160..219). It must be dropped so 220..229 are not lost.
      releaseHeld.resolve();
      await page.waitForTimeout(300);

      assert.equal(await banner.count(), 1, "gap banner must stay when late fill response is dropped");
      assert.equal(await fillBtn.isEnabled(), true, "fill button must re-enable after stale fill is dropped");
      assert.equal(await chat.locator(".tl-gap-err").count(), 0, "stale fill drop must not show an error");

      // Clicking Load missed messages again fills from the moved gap cursor (230) with zero holes or duplicates.
      const cursorsBeforeRetry = beforeCursors.length;
      for (let i = 0; i < 6; i++) {
        if ((await banner.count()) === 0) break;
        await fillBtn.click();
        await page.waitForTimeout(200);
      }
      assert.equal(await banner.count(), 0, "gap banner must disappear once refilled cleanly");
      assert.ok(beforeCursors.length > cursorsBeforeRetry, "retry must request the gap again");
      const firstRetryCursor = beforeCursors[cursorsBeforeRetry];
      assert.ok(firstRetryCursor !== beforeCursors[cursorsBeforeRetry - 1], `retry cursor must advance to moved gap front, got ${firstRetryCursor} vs ${beforeCursors[cursorsBeforeRetry - 1]}`);

      const ids = await list.evaluate((el) =>
        [...el.innerText.matchAll(/MSG_(\d{4})_[QA]/g)].map((m) => Number(m[1])),
      );
      assert.equal(ids.length, new Set(ids).size, "no duplicate messages after refilling gap");
      for (let i = 1; i < ids.length; i++) {
        assert.ok(ids[i] > ids[i - 1], `out of order at index ${i}: ${ids[i - 1]} before ${ids[i]}`);
      }
      for (let expected = 100; expected <= 589; expected++) {
        assert.ok(ids.includes(expected), `missing row MSG_${String(expected).padStart(4, "0")} after refill`);
      }
    } finally {
      releaseHeld.resolve();
    }
  });
});

test("idea-3684: switching agent in the app while a fill is in flight drops stale fill and preserves new agent fill state", { skip }, async (t) => {
  await session(t, async ({ openPage, baseUrl }) => {
    const AGENT_A = "rn-proj-a";
    const AGENT_B = "rn-proj-b";
    const twoAgents = [
      { id: AGENT_A, title: "Alpha", status: "idle", model: "claude-opus-5-6", cwd: "/workspace/VibeSquad", provider: "claude", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" } },
      { id: AGENT_B, title: "Beta", status: "idle", model: "claude-opus-5-6", cwd: "/workspace/OtherProj", provider: "claude", labels: { team: "otherproj", lane: "otherproj", role: "lead" } },
    ];
    const twoTeams = [
      { id: "vibesquad", name: "VibeSquad", color: "#9b72e8", paths: ["VibeSquad"], lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] }] },
      { id: "otherproj", name: "OtherProj", color: "#4da3ff", paths: ["OtherProj"], lanes: [{ id: "otherproj", name: "OtherProj", hub: true, paths: ["OtherProj"] }] },
    ];

    let rowsA = makePrefixedMessages(160, "A_MSG_");
    let rowsB = makePrefixedMessages(160, "B_MSG_");
    let holdA = false;
    let holdB = false;
    const capturedA = makeDeferred();
    const releaseA = makeDeferred();
    const capturedB = makeDeferred();
    const releaseB = makeDeferred();

    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.__sseSources = [];
        window.EventSource = class {
          constructor(url) {
            this.url = url;
            window.__sseSources.push(this);
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: ${JSON.stringify(JSON.stringify({ kind: "roster", agents: twoAgents }))} });
            }, 0);
          }
          close() {}
        };`,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams: twoTeams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const reqUrl = route.request().url();
          const { pathname, searchParams } = new URL(reqUrl);
          if (pathname.endsWith("/timeline")) {
            const direction = searchParams.get("direction") || "tail";
            if (pathname.includes(AGENT_A)) {
              if (direction === "before" && holdA) {
                holdA = false;
                capturedA.resolve();
                await releaseA.promise;
                await route.fulfill({ status: 500, json: { error: "STALE_AGENT_A_ERROR" } }).catch(() => {});
                return;
              }
              return route.fulfill({ json: pageFor(rowsA, reqUrl) });
            }
            if (pathname.includes(AGENT_B)) {
              if (direction === "before" && holdB) {
                holdB = false;
                const payload = pageFor(rowsB, reqUrl);
                capturedB.resolve();
                await releaseB.promise;
                await route.fulfill({ json: payload }).catch(() => {});
                return;
              }
              return route.fulfill({ json: pageFor(rowsB, reqUrl) });
            }
          }
          return commonRoutes(route, pathname);
        }],
      ],
    });

    try {
      await page.goto(`${baseUrl}/?team=vibesquad`);
      const chat = page.locator("#shell-v2-overlord-chat");
      await chat.getByText("A_MSG_0159_A").waitFor({ state: "visible" });
      await chat.getByText("A_MSG_0110_Q").scrollIntoViewIfNeeded();

      // Create gap on Agent A and hold its fillGap request.
      rowsA = makePrefixedMessages(580, "A_MSG_");
      await page.evaluate((payload) => {
        for (const es of window.__sseSources) {
          es.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: payload }) });
        }
      }, twoAgents.map((a) => (a.id === AGENT_A ? { ...a, status: "running" } : a)));
      await chat.getByText("A_MSG_0579_A").waitFor({ state: "attached", timeout: 10_000 });
      const banner = chat.getByTestId("tl-gap-banner");
      await banner.waitFor({ state: "attached", timeout: 10_000 });
      await banner.scrollIntoViewIfNeeded();

      holdA = true;
      const fillBtn = chat.getByTestId("tl-gap-fill-btn");
      await fillBtn.click();
      await capturedA.promise;

      // Switch to Agent B IN THE APP via the project rail (no page.goto reload).
      await page.locator('[data-rail-project="otherproj"]').click();
      await chat.getByText("B_MSG_0159_A").waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await banner.count(), 0, "Agent A gap banner must not leak to Agent B");

      // Create gap on Agent B (59 missed rows so one fill bridges cleanly) and start Agent B's own fillGap (held).
      await chat.getByText("B_MSG_0110_Q").scrollIntoViewIfNeeded();
      rowsB = makePrefixedMessages(579, "B_MSG_");
      await page.evaluate((payload) => {
        for (const es of window.__sseSources) {
          es.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: payload }) });
        }
      }, twoAgents.map((a) => (a.id === AGENT_B ? { ...a, status: "running" } : a)));
      await chat.getByText("B_MSG_0578_Q").waitFor({ state: "attached", timeout: 10_000 });
      await banner.waitFor({ state: "attached", timeout: 10_000 });
      await banner.scrollIntoViewIfNeeded();

      holdB = true;
      await fillBtn.click();
      await capturedB.promise;
      assert.equal(await fillBtn.isDisabled(), true, "Agent B fill button disabled while loading");

      // Release Agent A's late failing fill: must NOT show error, leak rows, or re-enable Agent B's button.
      releaseA.resolve();
      await page.waitForTimeout(300);

      assert.equal(await fillBtn.isDisabled(), true, "Agent A late fill must not clobber Agent B fillingGap state");
      assert.equal(await chat.locator(".tl-gap-err").count(), 0, "Agent A error must not leak onto Agent B");
      assert.equal(await chat.locator(".timeline").evaluate((el) => el.innerText.includes("A_MSG_")), false, "no Agent A rows in Agent B");

      // Now release Agent B's own fill and confirm it completes cleanly.
      releaseB.resolve();
      await page.waitForTimeout(300);
      assert.equal(await banner.count(), 0, "Agent B gap closes once its own fill resolves");
      const idsB = await chat.locator(".timeline").evaluate((el) =>
        [...el.innerText.matchAll(/B_MSG_(\d{4})_[QA]/g)].map((m) => Number(m[1])),
      );
      assert.equal(idsB.length, new Set(idsB).size, "no duplicates in Agent B");
      for (let expected = 100; expected <= 578; expected++) {
        assert.ok(idsB.includes(expected), `missing row B_MSG_${String(expected).padStart(4, "0")}`);
      }
    } finally {
      releaseA.resolve();
      releaseB.resolve();
    }
  });
});

test("idea-3684: live lead handoff while a fill is in flight drops stale fill and preserves successor fill state", { skip }, async (t) => {
  await session(t, async ({ openPage, baseUrl }) => {
    const LEAD_0 = {
      id: "rn-lead-0",
      title: "(old) Hub0",
      status: "closed",
      archivedAt: "2026-12-24T18:30:00.000Z",
      model: "gemini-3-pro",
      cwd: "/workspace/VibeSquad",
      provider: "gemini",
      labels: { team: "vibesquad", lane: "vibesquad", role: "former-lead", ord: "0" },
    };
    const LEAD_1 = {
      id: "rn-lead-1",
      title: "★ HUB ord1",
      status: "idle",
      model: "claude-opus-4-6",
      cwd: "/workspace/VibeSquad",
      provider: "claude",
      labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1", "vs.handoff-from": "rn-lead-0" },
    };
    const LEAD_1_OLD = {
      ...LEAD_1,
      title: "(old) Hub1",
      status: "closed",
      archivedAt: "2026-12-24T19:10:00.000Z",
      labels: { team: "vibesquad", lane: "vibesquad", role: "former-lead", ord: "1", "vs.handoff-from": "rn-lead-0" },
    };
    const LEAD_2 = {
      id: "rn-lead-2",
      title: "★ HUB ord2",
      status: "idle",
      model: "gpt-5.4",
      cwd: "/workspace/VibeSquad",
      provider: "codex",
      labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "2", "vs.handoff-from": "rn-lead-1" },
    };
    const oneTeam = [{
      id: "vibesquad",
      name: "VibeSquad",
      color: "#9b72e8",
      paths: ["VibeSquad"],
      lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] }],
    }];

    let rows1 = makePrefixedMessages(160, "L1_MSG_");
    let rows2 = makePrefixedMessages(160, "L2_MSG_");
    let hold1 = false;
    let hold2 = false;
    const captured1 = makeDeferred();
    const release1 = makeDeferred();
    const captured2 = makeDeferred();
    const release2 = makeDeferred();
    let rosterAgents = [LEAD_1];

    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.__sseSources = [];
        window.EventSource = class {
          constructor(url) {
            this.url = url;
            window.__sseSources.push(this);
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: ${JSON.stringify(JSON.stringify({ kind: "roster", agents: [LEAD_0, LEAD_1] }))} });
            }, 0);
          }
          close() {}
        };`,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams: oneTeam, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const reqUrl = route.request().url();
          const { pathname, searchParams } = new URL(reqUrl);
          if (pathname.endsWith("/timeline")) {
            const direction = searchParams.get("direction") || "tail";
            if (pathname.includes(LEAD_0.id)) {
              return route.fulfill({ json: pageFor(makePrefixedMessages(2, "L0_MSG_"), reqUrl) });
            }
            if (pathname.includes(LEAD_1.id)) {
              if (direction === "before" && hold1) {
                hold1 = false;
                captured1.resolve();
                await release1.promise;
                await route.fulfill({ status: 500, json: { error: "STALE_LEAD_1_ERROR" } }).catch(() => {});
                return;
              }
              return route.fulfill({ json: pageFor(rows1, reqUrl) });
            }
            if (pathname.includes(LEAD_2.id)) {
              if (direction === "before" && hold2) {
                hold2 = false;
                const payload = pageFor(rows2, reqUrl);
                captured2.resolve();
                await release2.promise;
                await route.fulfill({ json: payload }).catch(() => {});
                return;
              }
              return route.fulfill({ json: pageFor(rows2, reqUrl) });
            }
          }
          if (pathname.includes(`/agents/${LEAD_0.id}`) && !pathname.endsWith("/timeline")) return route.fulfill({ json: LEAD_0 });
          if (pathname.includes(`/agents/${LEAD_1.id}`) && !pathname.endsWith("/timeline")) return route.fulfill({ json: LEAD_1_OLD });
          if (pathname.includes(`/agents/${LEAD_2.id}`) && !pathname.endsWith("/timeline")) return route.fulfill({ json: LEAD_2 });
          return commonRoutes(route, pathname);
        }],
      ],
    });

    try {
      await page.goto(`${baseUrl}/?team=vibesquad`);
      const chat = page.locator("#shell-v2-overlord-chat");
      await chat.getByText("L1_MSG_0159_A").waitFor({ state: "visible" });
      await chat.getByText("L1_MSG_0110_Q").scrollIntoViewIfNeeded();

      // Create gap on lead 1 and hold its fillGap request.
      rows1 = makePrefixedMessages(580, "L1_MSG_");
      rosterAgents = [LEAD_0, { ...LEAD_1, status: "running" }];
      await page.evaluate((payload) => {
        for (const es of window.__sseSources) {
          es.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: payload }) });
        }
      }, rosterAgents);
      await chat.getByText("L1_MSG_0579_A").waitFor({ state: "attached", timeout: 10_000 });
      const banner = chat.getByTestId("tl-gap-banner");
      await banner.waitFor({ state: "attached", timeout: 10_000 });
      await banner.scrollIntoViewIfNeeded();

      hold1 = true;
      const fillBtn = chat.getByTestId("tl-gap-fill-btn");
      await fillBtn.click();
      await captured1.promise;

      // Live lead handoff (same rootKey/lane!) from rn-lead-1 to rn-lead-2 while lead 1's fill is in flight.
      rosterAgents = [LEAD_0, LEAD_1_OLD, LEAD_2];
      await page.evaluate((payload) => {
        for (const es of window.__sseSources) {
          es.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: payload }) });
        }
      }, rosterAgents);
      await chat.getByText("L2_MSG_0159_A").waitFor({ state: "attached", timeout: 10_000 });
      assert.equal(await banner.count(), 0, "lead 1 gap banner must clear on live handoff");

      // Create gap on lead 2 (59 missed rows so one fill bridges cleanly) and start lead 2's own fillGap (held).
      await chat.getByText("L2_MSG_0110_Q").scrollIntoViewIfNeeded();
      rows2 = makePrefixedMessages(579, "L2_MSG_");
      rosterAgents = [LEAD_0, LEAD_1_OLD, { ...LEAD_2, status: "running" }];
      await page.evaluate((payload) => {
        for (const es of window.__sseSources) {
          es.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: payload }) });
        }
      }, rosterAgents);
      await chat.getByText("L2_MSG_0578_Q").waitFor({ state: "attached", timeout: 10_000 });
      await banner.waitFor({ state: "attached", timeout: 10_000 });
      await banner.scrollIntoViewIfNeeded();

      hold2 = true;
      await fillBtn.click();
      await captured2.promise;
      assert.equal(await fillBtn.isDisabled(), true, "lead 2 fill button disabled while loading");

      // Release lead 1's late fill: must NOT clobber lead 2's fillingGap state or leak an error.
      release1.resolve();
      await page.waitForTimeout(300);

      assert.equal(await fillBtn.isDisabled(), true, "lead 1 stale fill must not clobber lead 2 fillingGap state");
      assert.equal(await chat.locator(".tl-gap-err").count(), 0, "lead 1 error must not leak onto lead 2");

      // Release lead 2's own fill and confirm it completes cleanly with no duplicates or holes.
      release2.resolve();
      await page.waitForTimeout(300);
      assert.equal(await banner.count(), 0, "lead 2 gap closes once its own fill resolves");
      const ids2 = await chat.locator(".timeline").evaluate((el) =>
        [...el.innerText.matchAll(/L2_MSG_(\d{4})_[QA]/g)].map((m) => Number(m[1])),
      );
      assert.equal(ids2.length, new Set(ids2).size, "no duplicates in lead 2");
      for (let expected = 100; expected <= 578; expected++) {
        assert.ok(ids2.includes(expected), `missing row L2_MSG_${String(expected).padStart(4, "0")}`);
      }
    } finally {
      release1.resolve();
      release2.resolve();
    }
  });
});

// ─── idea-3691: supersede a hung fillGap when a gap moves so retries start immediately ───

test("idea-3691: hung fill is superseded when gap moves so retry completes and late answer changes nothing", { skip }, async (t) => {
  await session(t, async ({ openPage, baseUrl }) => {
    let all = makeMessages(160);
    let holdFirstBefore = false;
    const firstCaptured = makeDeferred();
    const releaseFirst = makeDeferred();
    const beforeCursors = [];

    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.__sseSources = [];
        window.EventSource = class {
          constructor(url) {
            this.url = url;
            window.__sseSources.push(this);
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: ${JSON.stringify(JSON.stringify({ kind: "roster", agents }))} });
            }, 0);
          }
          close() {}
        };`,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const reqUrl = route.request().url();
          const { pathname, searchParams } = new URL(reqUrl);
          if (pathname.endsWith("/timeline")) {
            const direction = searchParams.get("direction") || "tail";
            if (direction === "before") {
              beforeCursors.push(searchParams.get("cursor"));
              if (holdFirstBefore) {
                holdFirstBefore = false;
                firstCaptured.resolve();
                await releaseFirst.promise;
                const poison = {
                  entries: [{
                    seqStart: 140,
                    seqEnd: 140,
                    timestamp: "2026-12-24T00:02:20.000Z",
                    item: { type: "user_message", text: "STALE_POISON_9999_Q late superseded fill" },
                  }],
                  hasOlder: false,
                  startCursor: { epoch: "runner", seq: 140 },
                };
                await route.fulfill({ json: poison }).catch(() => {});
                return;
              }
            }
            return route.fulfill({ json: pageFor(all, reqUrl) });
          }
          return commonRoutes(route, pathname);
        }],
      ],
    });

    try {
      await page.goto(`${baseUrl}/?team=vibesquad`);
      const chat = page.locator("#shell-v2-overlord-chat");
      const list = chat.locator(".timeline");
      await chat.getByText("MSG_0159_A").waitFor({ state: "visible" });
      await chat.getByText("MSG_0110_Q").scrollIntoViewIfNeeded();

      // Advance 420 rows so auto-bridge caps gap tail at 360 rows (220..579).
      all = makeMessages(580);
      await page.evaluate((payload) => {
        for (const es of window.__sseSources) {
          es.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: payload }) });
        }
      }, agents.map((a) => (a.id === OVERLORD ? { ...a, status: "running" } : a)));
      await chat.getByText("MSG_0579_A").waitFor({ state: "attached", timeout: 10_000 });
      const banner = chat.getByTestId("tl-gap-banner");
      await banner.waitFor({ state: "attached", timeout: 10_000 });
      await banner.scrollIntoViewIfNeeded();
      await chat.getByText("MSG_0220_Q").waitFor({ state: "attached", timeout: 10_000 });

      // Start first fill request (before 220) and leave it hanging.
      const beforeStartCount = beforeCursors.length;
      holdFirstBefore = true;
      const fillBtn = chat.getByTestId("tl-gap-fill-btn");
      await fillBtn.click();
      await firstCaptured.promise;
      assert.equal(await fillBtn.isDisabled(), true, "fill button disabled while first fill is in flight");
      assert.equal(beforeCursors.length, beforeStartCount + 1, "first fill request started");

      // Advance 10 more rows (580..589): live rows trim 220..229 so gap moves to 230..589.
      all = makeMessages(590);
      await page.evaluate((payload) => {
        for (const es of window.__sseSources) {
          es.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: payload }) });
        }
      }, agents.map((a) => (a.id === OVERLORD ? { ...a, status: "idle" } : a)));
      await chat.getByText("MSG_0589_A").waitFor({ state: "attached", timeout: 10_000 });
      await page.waitForTimeout(150);
      assert.equal(await chat.getByText("MSG_0220_Q").count(), 0, "front of gap tail trimmed to 230");

      // First request is still hanging, yet the moved gap must supersede it and re-enable retry immediately.
      assert.equal(await fillBtn.isEnabled(), true, "fill button must re-enable when gap moves while first request hangs");

      // Second fill (before 230) starts and completes cleanly while first request is still hanging.
      await fillBtn.click();
      await chat.getByText("MSG_0170_Q").waitFor({ state: "attached", timeout: 10_000 });
      await page.waitForTimeout(150);
      assert.equal(beforeCursors.length, beforeStartCount + 2, "second fill request fired while first remained hung");
      assert.notEqual(beforeCursors[beforeStartCount + 1], beforeCursors[beforeStartCount], "second fill targets the moved gap cursor");
      assert.equal(await banner.count(), 1, "gap stays open with rows 160..169 still missing");
      assert.equal(await fillBtn.isEnabled(), true, "fill button re-enabled after second partial fill completes");

      const bannerBeforeLate = await banner.innerText();
      const idsBeforeLate = await list.evaluate((el) =>
        [...el.innerText.matchAll(/MSG_(\d{4})_[QA]/g)].map((m) => Number(m[1])),
      );

      // Resolve the hung first request late with poisoned content: nothing must change.
      releaseFirst.resolve();
      await page.waitForTimeout(300);

      assert.equal(await list.evaluate((el) => el.innerText.includes("STALE_POISON_9999_Q")), false, "late superseded fill must not write messages");
      assert.equal(await banner.innerText(), bannerBeforeLate, "late superseded fill must not change gap marker");
      assert.equal(await fillBtn.isEnabled(), true, "late superseded fill must not break fill button state");
      assert.equal(await chat.locator(".tl-gap-err").count(), 0, "late superseded fill must not show error");
      const idsAfterLate = await list.evaluate((el) =>
        [...el.innerText.matchAll(/MSG_(\d{4})_[QA]/g)].map((m) => Number(m[1])),
      );
      assert.deepEqual(idsAfterLate, idsBeforeLate, "late superseded fill must not add, drop, or reorder rows");

      // Finish closing the remaining gap (160..169) and verify contiguous ordering with zero duplicates.
      await fillBtn.click();
      await banner.waitFor({ state: "detached", timeout: 10_000 });
      const finalIds = await list.evaluate((el) =>
        [...el.innerText.matchAll(/MSG_(\d{4})_[QA]/g)].map((m) => Number(m[1])),
      );
      assert.equal(finalIds.length, new Set(finalIds).size, "no duplicate messages after closing gap");
      for (let i = 1; i < finalIds.length; i++) {
        assert.ok(finalIds[i] > finalIds[i - 1], `out of order at index ${i}: ${finalIds[i - 1]} before ${finalIds[i]}`);
      }
      for (let expected = 100; expected <= 589; expected++) {
        assert.ok(finalIds.includes(expected), `missing row MSG_${String(expected).padStart(4, "0")}`);
      }
    } finally {
      releaseFirst.resolve();
    }
  });
});

test("idea-3691: late error from superseded fill does not clear newer retry in-flight state", { skip }, async (t) => {
  await session(t, async ({ openPage, baseUrl }) => {
    let all = makeMessages(160);
    let captureFills = false;
    let fillCall = 0;
    const firstCaptured = makeDeferred();
    const releaseFirst = makeDeferred();
    const secondCaptured = makeDeferred();
    const releaseSecond = makeDeferred();
    const beforeCursors = [];

    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.__sseSources = [];
        window.EventSource = class {
          constructor(url) {
            this.url = url;
            window.__sseSources.push(this);
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: ${JSON.stringify(JSON.stringify({ kind: "roster", agents }))} });
            }, 0);
          }
          close() {}
        };`,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const reqUrl = route.request().url();
          const { pathname, searchParams } = new URL(reqUrl);
          if (pathname.endsWith("/timeline")) {
            const direction = searchParams.get("direction") || "tail";
            if (direction === "before" && captureFills) {
              fillCall++;
              beforeCursors.push(searchParams.get("cursor"));
              if (fillCall === 1) {
                firstCaptured.resolve();
                await releaseFirst.promise;
                await route.fulfill({ status: 500, json: { error: "STALE_REQ1_ERROR" } }).catch(() => {});
                return;
              }
              if (fillCall === 2) {
                const payload = pageFor(all, reqUrl);
                secondCaptured.resolve();
                await releaseSecond.promise;
                await route.fulfill({ json: payload }).catch(() => {});
                return;
              }
            }
            return route.fulfill({ json: pageFor(all, reqUrl) });
          }
          return commonRoutes(route, pathname);
        }],
      ],
    });

    try {
      await page.goto(`${baseUrl}/?team=vibesquad`);
      const chat = page.locator("#shell-v2-overlord-chat");
      const list = chat.locator(".timeline");
      await chat.getByText("MSG_0159_A").waitFor({ state: "visible" });
      await chat.getByText("MSG_0110_Q").scrollIntoViewIfNeeded();

      all = makeMessages(580);
      await page.evaluate((payload) => {
        for (const es of window.__sseSources) {
          es.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: payload }) });
        }
      }, agents.map((a) => (a.id === OVERLORD ? { ...a, status: "running" } : a)));
      await chat.getByText("MSG_0579_A").waitFor({ state: "attached", timeout: 10_000 });
      const banner = chat.getByTestId("tl-gap-banner");
      await banner.waitFor({ state: "attached", timeout: 10_000 });
      await banner.scrollIntoViewIfNeeded();

      // Hang first fill (before 220).
      captureFills = true;
      const fillBtn = chat.getByTestId("tl-gap-fill-btn");
      await fillBtn.click();
      await firstCaptured.promise;

      // Move gap to 230..589 so retry can start while first fill is still hung.
      all = makeMessages(590);
      await page.evaluate((payload) => {
        for (const es of window.__sseSources) {
          es.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: payload }) });
        }
      }, agents.map((a) => (a.id === OVERLORD ? { ...a, status: "idle" } : a)));
      await chat.getByText("MSG_0589_A").waitFor({ state: "attached", timeout: 10_000 });
      await page.waitForTimeout(150);

      // Start second fill (before 230) and hold it in flight.
      assert.equal(await fillBtn.isEnabled(), true, "retry button must re-enable after gap moves");
      await fillBtn.click();
      await secondCaptured.promise;
      assert.equal(await fillBtn.isDisabled(), true, "button disabled while second fill is in flight");
      assert.equal(beforeCursors.length, 2, "two distinct requests started across moved gap");

      // Late failing response from first fill must NOT clear second fill's in-flight state or show an error.
      releaseFirst.resolve();
      await page.waitForTimeout(300);
      assert.equal(await fillBtn.isDisabled(), true, "late first fill must not clear second fill in-flight state");
      assert.equal(await chat.locator(".tl-gap-err").count(), 0, "late first fill error must not appear");
      assert.equal(beforeCursors.length, 2, "no extra fill started for the same gap");

      // Release second fill and complete the remaining gap.
      releaseSecond.resolve();
      await chat.getByText("MSG_0170_Q").waitFor({ state: "attached", timeout: 10_000 });
      await fillBtn.click();
      await banner.waitFor({ state: "detached", timeout: 10_000 });
      const finalIds = await list.evaluate((el) =>
        [...el.innerText.matchAll(/MSG_(\d{4})_[QA]/g)].map((m) => Number(m[1])),
      );
      assert.equal(finalIds.length, new Set(finalIds).size, "no duplicate messages after closing gap");
      for (let i = 1; i < finalIds.length; i++) {
        assert.ok(finalIds[i] > finalIds[i - 1], `out of order at index ${i}: ${finalIds[i - 1]} before ${finalIds[i]}`);
      }
      for (let expected = 100; expected <= 589; expected++) {
        assert.ok(finalIds.includes(expected), `missing row MSG_${String(expected).padStart(4, "0")}`);
      }
    } finally {
      releaseFirst.resolve();
      releaseSecond.resolve();
    }
  });
});
