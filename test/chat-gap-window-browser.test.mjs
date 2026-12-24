import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const SHOT_DIR = "/home/brimblebean/.vibesquad/scratch/VibeSquad/hub-newlook-chat";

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
