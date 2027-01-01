// idea-4865: Prevent stale predecessor chats from being spliced directly into an incomplete current tail.
// Proves:
// 1. Phone (390x844) Chat tab: transient 502 on initial load followed by reconnect into a tool-heavy long
//    session (hasOlder: true) must NEVER splice the old predecessor ahead of the incomplete tail, and must
//    preserve all intervening history in chronological order via Load older messages (no dupes, no lost rows).
// 2. Live handoff (stable handoffMountKey): switching from lead-1 to an already-long lead-2 (hasOlder: true)
//    must NOT leave lead-1 spliced ahead of lead-2's incomplete tail; paging back loads lead-2's intervening
//    messages first, then lead-1's authoritative tail once lead-2 reaches its beginning.
// 3. Live handoff jumping over an intervening lead (lead-1 -> lead-3 where lead-3.handoff-from = lead-2):
//    must NEVER splice lead-1 directly ahead of lead-3 or skip lead-2.
// 4. Phone (390x844) long tool-heavy session: scroll stays pinned to newest on live appends, stays put when
//    scrolled up, and saves before/after screenshots under $VS_TEST_SHOTS_DIR (or ~/.cache/vs-test-tmp).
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
  process.env.VS_TEST_SHOTS_DIR || join(homedir(), ".cache", "vs-test-tmp", "idea-4865-shots");

const teams = [
  {
    id: "vibesquad",
    name: "VibeSquad",
    color: "#9b72e8",
    paths: ["VibeSquad"],
    lanes: [{ id: "vibesquad", name: "Overlord", hub: true, paths: ["VibeSquad"] }],
  },
];

// Prior day 10:01 PM ET == 2026-12-31T03:01:00Z (EST = UTC-5)
const PRED_BASE_MS = Date.parse("2026-12-31T03:00:00.000Z");
// Prior day 10:06 PM ET == 2026-12-31T03:06:00Z
const CUR_START_MS = Date.parse("2026-12-31T03:06:00.000Z");
// Today 11:50 AM ET == 2026-12-31T16:50:00Z
const CUR_LATEST_MS = Date.parse("2026-12-31T16:50:00.000Z");

const PRED_WORKTREE_Q = "Can we move that worktree cleanup before the next batch?";
const CUR_MID_OWNER = "INTERVENING_OWNER_MSG_OVERNIGHT: keep the rollout paused until morning";
const CUR_MID_REPLY = "INTERVENING_REPLY_OVERNIGHT: paused rollout and captured snapshot.";
const CUR_TAIL_OWNER = "TODAY_OWNER_MSG: how much disk space is free now?";
const CUR_LATEST_REPLY = "Storage cleanup finished — 14 GB freed and old worktrees swept.";
const LEAD_2_INTERVENING_MSG = "INTERVENING_LEAD2_MSG: handled the midnight migration";

const LEAD_0 = {
  id: "rn-lead-0",
  title: "(old) Hub0",
  status: "closed",
  archivedAt: new Date(PRED_BASE_MS - 3600_000).toISOString(),
  createdAt: new Date(PRED_BASE_MS - 7200_000).toISOString(),
  model: "claude-opus-4-6",
  cwd: "/workspace/VibeSquad",
  provider: "claude",
  labels: { team: "vibesquad", lane: "vibesquad", role: "former-lead", ord: "0" },
};

const LEAD_1 = {
  id: "rn-lead-1",
  title: "(old) Hub1",
  status: "closed",
  archivedAt: new Date(CUR_START_MS).toISOString(),
  createdAt: new Date(PRED_BASE_MS - 3600_000).toISOString(),
  model: "claude-opus-4-6",
  cwd: "/workspace/VibeSquad",
  provider: "claude",
  labels: { team: "vibesquad", lane: "vibesquad", role: "former-lead", ord: "1", "vs.handoff-from": "rn-lead-0" },
};

const LEAD_2_LONG = {
  id: "rn-lead-2",
  title: "Overlord",
  status: "idle",
  createdAt: new Date(CUR_START_MS).toISOString(),
  model: "claude-opus-4-6",
  cwd: "/workspace/VibeSquad",
  provider: "claude",
  labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "2", "vs.handoff-from": "rn-lead-1" },
};

function buildPredEvents() {
  const events = [];
  const push = (ev, ts) => events.push({ ...ev, seq: events.length, ts });
  for (let i = 1; i <= 5; i++) {
    push({ type: "tool", phase: "call", id: `p1-${i}`, name: "Bash", input: { command: `echo pre ${i}` } }, PRED_BASE_MS + i * 1000);
    push({ type: "tool", phase: "result", id: `p1-${i}`, output: "ok" }, PRED_BASE_MS + i * 1000 + 200);
  }
  push({ type: "input", owner: true, text: PRED_WORKTREE_Q }, Date.parse("2026-12-31T03:01:00.000Z"));
  for (let i = 1; i <= 22; i++) {
    push({ type: "tool", phase: "call", id: `p2-${i}`, name: "Bash", input: { command: `echo post ${i}` } }, Date.parse("2026-12-31T03:01:10.000Z") + i * 1000);
    push({ type: "tool", phase: "result", id: `p2-${i}`, output: "ok" }, Date.parse("2026-12-31T03:01:10.000Z") + i * 1000 + 200);
  }
  push({ type: "turn_done" }, Date.parse("2026-12-31T03:05:00.000Z"));
  return events;
}

function buildLongCurrentEvents({ includeTailOwner = true } = {}) {
  const events = [];
  const push = (ev, ts) => events.push({ ...ev, seq: events.length, ts });
  let clock = CUR_START_MS;
  const tick = (ms = 5_000) => (clock += ms);

  push(
    {
      type: "input",
      text: "You are ★ HUB ord2, the successor lead for lane `vibesquad` (handoff trigger=cap from rn-lead-1).",
    },
    clock,
  );
  push({ type: "turn_done" }, tick(2_000));

  // Intervening owner conversation right after pickup (well before the last 60 projected entries!).
  push({ type: "input", owner: true, text: CUR_MID_OWNER }, tick(60_000));
  push({ type: "output", text: CUR_MID_REPLY }, tick(10_000));
  push({ type: "turn_done" }, tick(2_000));

  // Heavy tool/agent-update stretch (> 60 projected entries) so tail 60 is strictly incomplete.
  for (let i = 1; i <= 28; i++) {
    push({ type: "input", senderId: `rn-worker-${i}`, text: `Worker update ${i}` }, tick(30_000));
    push({ type: "tool", phase: "call", id: `m-${i}`, name: "Bash", input: { command: `echo step ${i}` } }, tick(1_000));
    push({ type: "tool", phase: "result", id: `m-${i}`, output: "ok" }, tick(1_000));
    push({ type: "output", text: `Logged worker update ${i}.` }, tick(1_000));
    push({ type: "turn_done" }, tick(1_000));
  }

  // Recent tail window: optionally include a recent owner message so autoPageForOwner stops on the tail 60.
  if (includeTailOwner) {
    push({ type: "input", owner: true, text: CUR_TAIL_OWNER }, CUR_LATEST_MS - 30_000);
  }
  for (let i = 1; i <= 4; i++) {
    push({ type: "input", senderId: `rn-upd-${i}`, text: `Recent check-in ${i}` }, CUR_LATEST_MS - 25_000 + i * 2_000);
    push({ type: "output", text: `Check-in ack ${i}.` }, CUR_LATEST_MS - 24_000 + i * 2_000);
    push({ type: "turn_done" }, CUR_LATEST_MS - 23_000 + i * 2_000);
  }
  push({ type: "output", text: CUR_LATEST_REPLY }, CUR_LATEST_MS);
  push({ type: "turn_done" }, CUR_LATEST_MS + 1_000);
  push({ type: "input", senderId: "rn-upd-final", text: "Trailing agent check-in" }, CUR_LATEST_MS + 5_000);
  push({ type: "output", text: "Trailing ack." }, CUR_LATEST_MS + 6_000);
  push({ type: "turn_done" }, CUR_LATEST_MS + 7_000);

  return events;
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

test("phone 390x844 Chat tab: transient initial 502 + reconnect into long session never splices stale predecessor into incomplete tail", { skip, timeout: 120_000 }, async (t) => {
  await mkdir(SHOTS_DIR, { recursive: true });
  const predEntries = toTimeline(buildPredEvents());
  const curEntries = toTimeline(buildLongCurrentEvents({ includeTailOwner: true }));
  assert.ok(curEntries.length > 90, `expected >90 current entries, got ${curEntries.length}`);

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let curCalls = 0;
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
              window.__emitRunner({ kind: "roster", agents: [${JSON.stringify(LEAD_2_LONG)}] });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams*", (route) => route.fulfill({ json: { revision: "4865", teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const url = new URL(route.request().url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            const direction = url.searchParams.get("direction") || "tail";
            const limit = Number(url.searchParams.get("limit") || 60);
            const cursorSeq = parseCursorSeq(url);
            timelineCalls.push({ id, direction, cursorSeq, limit });
            if (id === LEAD_2_LONG.id) {
              curCalls++;
              if (curCalls === 1) {
                return route.fulfill({ status: 502, json: { error: "VibeSquad server unreachable" } });
              }
              return route.fulfill({ json: pageEntries(curEntries, { direction, cursorSeq, limit }) });
            }
            if (id === LEAD_1.id) {
              return route.fulfill({ json: pageEntries(predEntries, { direction, cursorSeq, limit }) });
            }
            return route.fulfill({ json: { entries: [], hasOlder: false } });
          }
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) {
            const id = decodeURIComponent(agMatch[1]);
            const ag = id === LEAD_1.id ? LEAD_1 : id === LEAD_2_LONG.id ? LEAD_2_LONG : null;
            return ag ? route.fulfill({ json: { agent: ag, project: null } }) : route.fulfill({ status: 404, json: { error: "no such agent" } });
          }
          if (pathname.endsWith("/runner/agents")) {
            const archived = url.searchParams.get("archived") === "1";
            return route.fulfill({ json: { enabled: true, agents: archived ? [LEAD_1] : [LEAD_2_LONG] } });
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
      ],
    });

    await page.goto(`${baseUrl}/?team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-cockpit").waitFor();
    await page.locator("#shell-v2-phone-tab-chat").tap();

    // Wait for the initial 502 error to settle on the timeline.
    await page.locator(".tl-error").waitFor({ timeout: 5000 });
    await page.waitForTimeout(250);

    // Simulate reconnect catch-up delivering current lead's incomplete tail (hasOlder: true).
    await page.evaluate(() => window.__emitRunner({ kind: "connected" }));
    await page.getByText(CUR_LATEST_REPLY).waitFor({ timeout: 5000 });
    await page.waitForTimeout(250);

    const shotLabel = process.env.VS_TEST_SHOT_LABEL || "after";
    await page.screenshot({ path: join(SHOTS_DIR, `phone-tail-${shotLabel}-390x844.png`) });

    const textAfterReconnect = await page.locator(".timeline").innerText();
    assert.doesNotMatch(
      textAfterReconnect,
      new RegExp(PRED_WORKTREE_Q.replace(/[?]/g, "\\?")),
      "stale predecessor question must NOT be spliced ahead of incomplete current tail",
    );
    assert.doesNotMatch(
      textAfterReconnect,
      /Overlord picked up where it left off/,
      "handoff pickup divider must NOT appear while current tail is incomplete",
    );
    assert.equal(
      timelineCalls.some((c) => c.id === LEAD_1.id),
      false,
      "predecessor must NOT be fetched before current lead finishes loading from its beginning",
    );

    // Follow newest: pinned at bottom after reconnect.
    const pinnedBottom = await page.locator(".timeline").evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 60);
    assert.equal(pinnedBottom, true, "phone chat should stay pinned to newest message after reconnect");

    // Now page back chronologically using Load older messages.
    const loadOlderBtn = page.getByTestId("tl-load-older-btn");
    await loadOlderBtn.waitFor();
    for (let step = 0; step < 8; step++) {
      if ((await page.getByText(CUR_MID_OWNER).count()) > 0 && (await page.getByText(PRED_WORKTREE_Q).count()) > 0) break;
      if ((await loadOlderBtn.count()) === 0) break;
      await loadOlderBtn.click();
      await page.waitForTimeout(200);
    }

    const fullText = await page.locator(".timeline").innerText();
    assert.match(fullText, new RegExp(PRED_WORKTREE_Q.replace(/[?]/g, "\\?")), "genuine predecessor history must appear once paged to beginning");
    assert.match(fullText, /Overlord picked up where it left off/, "handoff pickup divider must appear between predecessor and lead-2");
    assert.match(fullText, /INTERVENING_OWNER_MSG_OVERNIGHT/, "intervening current lead message must be preserved");
    assert.match(fullText, new RegExp(CUR_LATEST_REPLY), "latest reply must stay visible");

    // Exact chronological order and zero duplicates.
    const idxPred = fullText.indexOf(PRED_WORKTREE_Q);
    const idxDiv = fullText.indexOf("Overlord picked up where it left off");
    const idxMid = fullText.indexOf(CUR_MID_OWNER);
    const idxTail = fullText.indexOf(CUR_LATEST_REPLY);
    assert.ok(idxPred >= 0 && idxPred < idxDiv && idxDiv < idxMid && idxMid < idxTail, `unexpected order: ${idxPred}, ${idxDiv}, ${idxMid}, ${idxTail}`);
    assert.equal(fullText.split(CUR_MID_OWNER).length - 1, 1, "intervening owner message must not duplicate");
    assert.equal(fullText.split(CUR_LATEST_REPLY).length - 1, 1, "latest reply must not duplicate");
    assert.equal(fullText.split(PRED_WORKTREE_Q).length - 1, 1, "predecessor question must not duplicate");

    await page.getByText("Overlord picked up where it left off").scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS_DIR, `phone-scrolled-${shotLabel}-390x844.png`) });
  });
});

test("live handoff onto already-long successor does not splice carried predecessor into incomplete tail", { skip, timeout: 120_000 }, async (t) => {
  const predEntries = toTimeline(buildPredEvents());
  const curEntries = toTimeline(buildLongCurrentEvents({ includeTailOwner: true }));
  const liveLead1 = { ...LEAD_1, status: "idle", archivedAt: undefined, labels: { ...LEAD_1.labels, role: "lead" } };

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let activeAgents = [liveLead1];
    let archivedAgents = [];
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
      defaultTimeout: 12_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: [${JSON.stringify(liveLead1)}] });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams*", (route) => route.fulfill({ json: { revision: "4865-live", teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const url = new URL(route.request().url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            const direction = url.searchParams.get("direction") || "tail";
            const limit = Number(url.searchParams.get("limit") || 60);
            const cursorSeq = parseCursorSeq(url);
            const src = id === LEAD_1.id ? predEntries : id === LEAD_2_LONG.id ? curEntries : [];
            return route.fulfill({ json: pageEntries(src, { direction, cursorSeq, limit }) });
          }
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) {
            const id = decodeURIComponent(agMatch[1]);
            const ag = id === LEAD_1.id ? (archivedAgents[0] ?? liveLead1) : id === LEAD_2_LONG.id ? LEAD_2_LONG : null;
            return ag ? route.fulfill({ json: { agent: ag, project: null } }) : route.fulfill({ status: 404, json: { error: "no such agent" } });
          }
          if (pathname.endsWith("/runner/agents")) {
            const archived = url.searchParams.get("archived") === "1";
            return route.fulfill({ json: { enabled: true, agents: archived ? archivedAgents : activeAgents } });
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
      ],
    });

    await page.goto(`${baseUrl}/?team=vibesquad`);
    const chat = page.locator("#shell-v2-overlord-chat");
    await chat.getByText(PRED_WORKTREE_Q).waitFor();

    // Live handoff directly to LEAD_2_LONG (already has >90 entries, tail 60 hasOlder: true).
    activeAgents = [LEAD_2_LONG];
    archivedAgents = [LEAD_1];
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), [LEAD_2_LONG]);
    await chat.getByText(CUR_LATEST_REPLY).waitFor();
    await page.waitForTimeout(200);

    const afterHandoff = await chat.locator(".timeline").innerText();
    assert.doesNotMatch(
      afterHandoff,
      new RegExp(PRED_WORKTREE_Q.replace(/[?]/g, "\\?")),
      "carried predecessor must NOT be spliced ahead of incomplete successor tail",
    );
    assert.doesNotMatch(afterHandoff, /Overlord picked up where it left off/);

    // Scroll back chronologically via Load older messages -> intervening messages first, then lead-1.
    const loadOlderBtn = chat.getByTestId("tl-load-older-btn");
    for (let step = 0; step < 8; step++) {
      if ((await chat.getByText(CUR_MID_OWNER).count()) > 0 && (await chat.getByText(PRED_WORKTREE_Q).count()) > 0) break;
      if ((await loadOlderBtn.count()) === 0) break;
      await loadOlderBtn.click();
      await page.waitForTimeout(200);
    }
    const fullText = await chat.locator(".timeline").innerText();
    const idxPred = fullText.indexOf(PRED_WORKTREE_Q);
    const idxDiv = fullText.indexOf("Overlord picked up where it left off");
    const idxMid = fullText.indexOf(CUR_MID_OWNER);
    const idxTail = fullText.indexOf(CUR_LATEST_REPLY);
    assert.ok(idxPred >= 0 && idxPred < idxDiv && idxDiv < idxMid && idxMid < idxTail, `unexpected order: ${idxPred}, ${idxDiv}, ${idxMid}, ${idxTail}`);
  });
});

test("live handoff jumping from lead-1 to lead-3 does not skip intervening lead-2", { skip, timeout: 120_000 }, async (t) => {
  const lead1Live = { ...LEAD_1, status: "idle", archivedAt: undefined, labels: { ...LEAD_1.labels, role: "lead" } };
  const lead2 = {
    id: "rn-lead-2",
    title: "(old) Hub2",
    status: "closed",
    archivedAt: new Date(CUR_START_MS + 3600_000).toISOString(),
    createdAt: new Date(CUR_START_MS).toISOString(),
    model: "claude-opus-4-6",
    cwd: "/workspace/VibeSquad",
    provider: "claude",
    labels: { team: "vibesquad", lane: "vibesquad", role: "former-lead", ord: "2", "vs.handoff-from": "rn-lead-1" },
  };
  const lead3 = {
    id: "rn-lead-3",
    title: "Overlord",
    status: "idle",
    createdAt: new Date(CUR_LATEST_MS).toISOString(),
    model: "claude-opus-4-6",
    cwd: "/workspace/VibeSquad",
    provider: "claude",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "3", "vs.handoff-from": "rn-lead-2" },
  };

  const timelines = {
    "rn-lead-1": toTimeline(buildPredEvents()),
    "rn-lead-2": toTimeline([
      { seq: 0, ts: CUR_START_MS, type: "input", text: "You are ★ HUB ord2, the successor lead for lane `vibesquad` (handoff trigger=cap from rn-lead-1)." },
      { seq: 1, ts: CUR_START_MS + 10_000, type: "input", owner: true, text: LEAD_2_INTERVENING_MSG },
      { seq: 2, ts: CUR_START_MS + 20_000, type: "output", text: "Midnight migration finished cleanly." },
      { seq: 3, ts: CUR_START_MS + 25_000, type: "turn_done" },
    ]),
    "rn-lead-3": toTimeline([
      { seq: 0, ts: CUR_LATEST_MS, type: "input", text: "You are ★ HUB ord3, the successor lead for lane `vibesquad` (handoff trigger=cap from rn-lead-2)." },
      { seq: 1, ts: CUR_LATEST_MS + 5_000, type: "output", text: CUR_LATEST_REPLY },
      { seq: 2, ts: CUR_LATEST_MS + 6_000, type: "turn_done" },
    ]),
  };

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let activeAgents = [lead1Live];
    let archivedAgents = [];
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
      defaultTimeout: 12_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: [${JSON.stringify(lead1Live)}] });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams*", (route) => route.fulfill({ json: { revision: "4865-jump", teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const url = new URL(route.request().url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            const src = timelines[id] ?? [];
            return route.fulfill({ json: pageEntries(src, { direction: url.searchParams.get("direction") || "tail", cursorSeq: parseCursorSeq(url), limit: Number(url.searchParams.get("limit") || 60) }) });
          }
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) {
            const id = decodeURIComponent(agMatch[1]);
            const map = { "rn-lead-1": LEAD_1, "rn-lead-2": lead2, "rn-lead-3": lead3 };
            return map[id] ? route.fulfill({ json: { agent: map[id], project: null } }) : route.fulfill({ status: 404, json: { error: "no such agent" } });
          }
          if (pathname.endsWith("/runner/agents")) {
            const archived = url.searchParams.get("archived") === "1";
            return route.fulfill({ json: { enabled: true, agents: archived ? archivedAgents : activeAgents } });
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
      ],
    });

    await page.goto(`${baseUrl}/?team=vibesquad`);
    const chat = page.locator("#shell-v2-overlord-chat");
    await chat.getByText(PRED_WORKTREE_Q).waitFor();

    // Jump straight from lead-1 to lead-3, skipping intervening lead-2.
    activeAgents = [lead3];
    archivedAgents = [LEAD_1, lead2];
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), [lead3]);
    await chat.getByText(CUR_LATEST_REPLY).waitFor();
    await chat.getByText(LEAD_2_INTERVENING_MSG).waitFor();

    const beforeOlder = await chat.locator(".timeline").innerText();
    assert.match(beforeOlder, new RegExp(LEAD_2_INTERVENING_MSG), "intervening lead-2 must be loaded directly ahead of lead-3");
    assert.doesNotMatch(beforeOlder, new RegExp(PRED_WORKTREE_Q.replace(/[?]/g, "\\?")), "lead-1 must not be spliced directly ahead of lead-3 when lead-2 sits in between");

    // Load older brings lead-1 in chronological order ahead of lead-2.
    await chat.getByTestId("tl-load-older-btn").click();
    await chat.getByText(PRED_WORKTREE_Q).waitFor();
    const fullText = await chat.locator(".timeline").innerText();
    const i1 = fullText.indexOf(PRED_WORKTREE_Q);
    const i2 = fullText.indexOf(LEAD_2_INTERVENING_MSG);
    const i3 = fullText.indexOf(CUR_LATEST_REPLY);
    assert.ok(i1 >= 0 && i1 < i2 && i2 < i3, `expected lead-1 < lead-2 < lead-3, got ${i1}, ${i2}, ${i3}`);
  });
});

test("running->idle delayed first load: winning status refetch completes empty and nonempty tails, ignores stale response, and preserves error recovery", { skip, timeout: 120_000 }, async (t) => {
  const predEntries = toTimeline(buildPredEvents());
  const otherTeams = [
    ...teams,
    {
      id: "alpha",
      name: "Alpha",
      color: "#4da3ff",
      paths: ["Alpha"],
      lanes: [{ id: "alpha", name: "Overlord", hub: true, paths: ["Alpha"] }],
    },
    {
      id: "beta",
      name: "Beta",
      color: "#2ec27e",
      paths: ["Beta"],
      lanes: [{ id: "beta", name: "Overlord", hub: true, paths: ["Beta"] }],
    },
  ];
  const emptyLeadRunning = {
    id: "rn-empty-1",
    title: "Overlord",
    status: "running",
    createdAt: new Date(CUR_LATEST_MS).toISOString(),
    model: "claude-opus-4-6",
    cwd: "/workspace/Alpha",
    provider: "claude",
    labels: { team: "alpha", lane: "alpha", role: "lead", ord: "1" },
  };
  const emptyLeadIdle = { ...emptyLeadRunning, status: "idle" };

  const nonemptyLeadRunning = {
    id: "rn-nonempty-2",
    title: "Overlord",
    status: "running",
    createdAt: new Date(CUR_LATEST_MS).toISOString(),
    model: "claude-opus-4-6",
    cwd: "/workspace/VibeSquad",
    provider: "claude",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "2", "vs.handoff-from": "rn-lead-1" },
  };
  const nonemptyLeadIdle = { ...nonemptyLeadRunning, status: "idle" };

  const errLeadRunning = {
    id: "rn-err-1",
    title: "Overlord",
    status: "running",
    createdAt: new Date(CUR_LATEST_MS).toISOString(),
    model: "claude-opus-4-6",
    cwd: "/workspace/Beta",
    provider: "claude",
    labels: { team: "beta", lane: "beta", role: "lead", ord: "1" },
  };
  const errLeadIdle = { ...errLeadRunning, status: "idle" };

  const staleEntries = toTimeline([
    { seq: 0, ts: CUR_LATEST_MS, type: "output", text: "STALE_INITIAL_ENTRY_MUST_NOT_COMMIT" },
    { seq: 1, ts: CUR_LATEST_MS + 1000, type: "turn_done" },
  ]);
  const freshEntries = toTimeline([
    { seq: 0, ts: CUR_LATEST_MS, type: "input", text: "You are ★ HUB ord2, the successor lead for lane `vibesquad` (handoff trigger=cap from rn-lead-1)." },
    { seq: 1, ts: CUR_LATEST_MS + 1000, type: "output", text: "FRESH_STATUS_REPLY_4865" },
    { seq: 2, ts: CUR_LATEST_MS + 2000, type: "turn_done" },
  ]);
  const recoveredEntries = toTimeline([
    { seq: 0, ts: CUR_LATEST_MS, type: "output", text: "RECOVERED_AFTER_STATUS_502" },
    { seq: 1, ts: CUR_LATEST_MS + 1000, type: "turn_done" },
  ]);

  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const holdInitial = { "rn-empty-1": true, "rn-nonempty-2": true, "rn-err-1": true };
    let failErrStatus = false;
    const heldInitial = { "rn-empty-1": deferred(), "rn-nonempty-2": deferred(), "rn-err-1": deferred() };
    const initialStarted = { "rn-empty-1": deferred(), "rn-nonempty-2": deferred(), "rn-err-1": deferred() };
    let activeAgents = [emptyLeadRunning, nonemptyLeadRunning, errLeadRunning];

    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: ${JSON.stringify(activeAgents)} });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams*", (route) => route.fulfill({ json: { revision: "4865-m1", teams: otherTeams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const url = new URL(route.request().url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            if (id === "rn-empty-1") {
              if (holdInitial[id]) {
                initialStarted[id].resolve();
                await heldInitial[id].promise;
                return route.fulfill({ json: pageEntries(staleEntries, { direction: "tail", limit: 60 }) });
              }
              return route.fulfill({ json: { entries: [], hasOlder: false, lastSeq: -1, startCursor: null } });
            }
            if (id === "rn-nonempty-2") {
              if (holdInitial[id]) {
                initialStarted[id].resolve();
                await heldInitial[id].promise;
                return route.fulfill({ json: pageEntries(staleEntries, { direction: "tail", limit: 60 }) });
              }
              return route.fulfill({ json: pageEntries(freshEntries, { direction: "tail", limit: 60 }) });
            }
            if (id === "rn-err-1") {
              if (holdInitial[id]) {
                initialStarted[id].resolve();
                await heldInitial[id].promise;
                return route.fulfill({ json: pageEntries(staleEntries, { direction: "tail", limit: 60 }) });
              }
              if (failErrStatus) {
                return route.fulfill({ status: 502, json: { error: "Status refetch 502" } });
              }
              return route.fulfill({ json: pageEntries(recoveredEntries, { direction: "tail", limit: 60 }) });
            }
            if (id === LEAD_1.id) {
              return route.fulfill({ json: pageEntries(predEntries, { direction: "tail", limit: 40 }) });
            }
            return route.fulfill({ json: { entries: [], hasOlder: false } });
          }
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) {
            const id = decodeURIComponent(agMatch[1]);
            const map = { "rn-lead-1": LEAD_1, "rn-empty-1": emptyLeadIdle, "rn-nonempty-2": nonemptyLeadIdle, "rn-err-1": errLeadIdle };
            return map[id] ? route.fulfill({ json: { agent: map[id], project: null } }) : route.fulfill({ status: 404, json: { error: "no such agent" } });
          }
          if (pathname.endsWith("/runner/agents")) {
            const archived = url.searchParams.get("archived") === "1";
            return route.fulfill({ json: { enabled: true, agents: archived ? [LEAD_1] : activeAgents } });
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
      ],
    });

    // 1. Empty tail: running -> idle supersedes delayed first load; winning empty tail must complete loading.
    await page.goto(`${baseUrl}/?team=alpha`);
    const chat = page.locator("#shell-v2-overlord-chat");
    await initialStarted["rn-empty-1"].promise;
    holdInitial["rn-empty-1"] = false;
    activeAgents = [emptyLeadIdle, nonemptyLeadRunning, errLeadRunning];
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), activeAgents);
    await chat.getByTestId("tl-empty-indicator").waitFor({ timeout: 5000 });

    // Late resolution of superseded initial load must NOT clobber the empty tail.
    heldInitial["rn-empty-1"].resolve();
    await page.waitForTimeout(200);
    assert.doesNotMatch(await chat.locator(".timeline").innerText(), /STALE_INITIAL_ENTRY_MUST_NOT_COMMIT/);
    await chat.getByTestId("tl-empty-indicator").waitFor({ timeout: 2000 });

    // 2. Non-empty tail on handoff successor: running -> idle supersedes delayed first load;
    // winning non-empty tail must complete loading so predecessor fetches and renders.
    await page.goto(`${baseUrl}/?team=vibesquad`);
    await initialStarted["rn-nonempty-2"].promise;
    holdInitial["rn-nonempty-2"] = false;
    activeAgents = [emptyLeadIdle, nonemptyLeadIdle, errLeadRunning];
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), activeAgents);
    await chat.getByText("FRESH_STATUS_REPLY_4865").waitFor({ timeout: 5000 });
    await chat.getByText(PRED_WORKTREE_Q).waitFor({ timeout: 5000 });
    heldInitial["rn-nonempty-2"].resolve();
    await page.waitForTimeout(200);
    assert.doesNotMatch(await chat.locator(".timeline").innerText(), /STALE_INITIAL_ENTRY_MUST_NOT_COMMIT/);

    // 3. Error recovery: running -> idle supersedes delayed first load and returns 502;
    // error must surface (not stuck loading) and recover cleanly on reconnect.
    await page.goto(`${baseUrl}/?team=beta`);
    await initialStarted["rn-err-1"].promise;
    holdInitial["rn-err-1"] = false;
    failErrStatus = true;
    activeAgents = [emptyLeadIdle, nonemptyLeadIdle, errLeadIdle];
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), activeAgents);
    await chat.locator(".tl-error").waitFor({ timeout: 5000 });
    heldInitial["rn-err-1"].resolve();
    await page.waitForTimeout(1100); // past CATCHUP_COALESCE_MS (1000ms)
    assert.doesNotMatch(await chat.locator(".timeline").innerText(), /STALE_INITIAL_ENTRY_MUST_NOT_COMMIT/);
    failErrStatus = false;
    await page.evaluate(() => window.__emitRunner({ kind: "connected" }));
    await chat.getByText("RECOVERED_AFTER_STATUS_502").waitFor({ timeout: 5000 });
    assert.equal(await chat.locator(".tl-error").count(), 0, "error must clear after recovery");
  });
});

test("agent change while tail fetch is in flight: late response for previous agent cannot complete or pollute new agent", { skip, timeout: 120_000 }, async (t) => {
  const twoTeams = [
    ...teams,
    {
      id: "otherproj",
      name: "OtherProj",
      color: "#4da3ff",
      paths: ["OtherProj"],
      lanes: [{ id: "otherproj", name: "Overlord", hub: true, paths: ["OtherProj"] }],
    },
  ];
  const agentA = {
    id: "rn-agent-a",
    title: "Overlord A",
    status: "idle",
    createdAt: new Date(CUR_LATEST_MS).toISOString(),
    model: "claude-opus-4-6",
    cwd: "/workspace/VibeSquad",
    provider: "claude",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1" },
  };
  const agentB = {
    id: "rn-agent-b",
    title: "Overlord B",
    status: "idle",
    createdAt: new Date(CUR_LATEST_MS).toISOString(),
    model: "claude-opus-4-6",
    cwd: "/workspace/OtherProj",
    provider: "claude",
    labels: { team: "otherproj", lane: "otherproj", role: "lead", ord: "1" },
  };
  const entriesA = toTimeline([
    { seq: 0, ts: CUR_LATEST_MS, type: "output", text: "AGENT_A_LATE_RESPONSE_SECRET" },
    { seq: 1, ts: CUR_LATEST_MS + 1000, type: "turn_done" },
  ]);
  const entriesB = toTimeline([
    { seq: 0, ts: CUR_LATEST_MS, type: "output", text: "AGENT_B_AUTHORITATIVE_REPLY" },
    { seq: 1, ts: CUR_LATEST_MS + 1000, type: "turn_done" },
  ]);
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const startedA = deferred();
    const releaseA = deferred();
    const startedB = deferred();
    const releaseB = deferred();

    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: ${JSON.stringify([agentA, agentB])} });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams*", (route) => route.fulfill({ json: { revision: "4865-switch", teams: twoTeams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const url = new URL(route.request().url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            if (id === agentA.id) {
              startedA.resolve();
              await releaseA.promise;
              return route.fulfill({ json: pageEntries(entriesA, { direction: "tail", limit: 60 }) });
            }
            if (id === agentB.id) {
              startedB.resolve();
              await releaseB.promise;
              return route.fulfill({ json: pageEntries(entriesB, { direction: "tail", limit: 60 }) });
            }
            return route.fulfill({ json: { entries: [], hasOlder: false } });
          }
          if (pathname.endsWith("/runner/agents")) {
            return route.fulfill({ json: { enabled: true, agents: [agentA, agentB] } });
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
      ],
    });

    await page.goto(`${baseUrl}/?team=vibesquad`);
    await startedA.promise;

    // Switch to OtherProj while Agent A's tail fetch is still in flight.
    await page.getByRole("button", { name: /OtherProj/i }).first().click();
    await startedB.promise;

    // Release Agent A's stale response while Agent B is still loading.
    releaseA.resolve();
    await page.waitForTimeout(200);
    const chat = page.locator("#shell-v2-overlord-chat");
    assert.doesNotMatch(await chat.locator(".timeline").innerText(), /AGENT_A_LATE_RESPONSE_SECRET/);
    assert.equal(await chat.getByTestId("tl-empty-indicator").count(), 0, "wrong-agent response must not mark Agent B loaded");

    // Release Agent B's authoritative response.
    releaseB.resolve();
    await chat.getByText("AGENT_B_AUTHORITATIVE_REPLY").waitFor({ timeout: 5000 });
    assert.doesNotMatch(await chat.locator(".timeline").innerText(), /AGENT_A_LATE_RESPONSE_SECRET/);
  });
});

test("legacy predecessor fetch cancelled in flight retries cleanly without duplicate fetch loops or stale splice", { skip, timeout: 120_000 }, async (t) => {
  const predBuddy = {
    id: "rn-buddy-1",
    title: "(old) Buddy",
    status: "closed",
    createdAt: new Date(PRED_BASE_MS).toISOString(),
    model: "claude-opus-4-6",
    cwd: "/workspace/VibeSquad",
    provider: "claude",
    labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" },
  };
  const curBuddy = {
    id: "rn-buddy-2",
    title: "Buddy",
    status: "idle",
    createdAt: new Date(CUR_LATEST_MS).toISOString(),
    model: "gpt-5.4",
    cwd: "/workspace/VibeSquad",
    provider: "codex",
    labels: {
      team: "vibesquad",
      lane: "vibesquad",
      role: "brainstorm",
      "vs.restarted-from": "rn-buddy-1",
      "vs.restart-reason": "provider-switch",
    },
  };
  const predEntries = toTimeline([
    { seq: 0, ts: PRED_BASE_MS, type: "input", owner: true, text: "LEGACY_PRED_QUESTION_4865" },
    { seq: 1, ts: PRED_BASE_MS + 1000, type: "output", text: "LEGACY_PRED_ANSWER_4865" },
    { seq: 2, ts: PRED_BASE_MS + 2000, type: "turn_done" },
  ]);
  const curEntries = toTimeline([
    { seq: 0, ts: CUR_LATEST_MS, type: "input", owner: true, text: "LEGACY_CUR_QUESTION_4865" },
    { seq: 1, ts: CUR_LATEST_MS + 1000, type: "output", text: "LEGACY_CUR_ANSWER_4865" },
    { seq: 2, ts: CUR_LATEST_MS + 2000, type: "turn_done" },
  ]);
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let failCurTail = false;
    let holdPred = true;
    let predCalls = 0;
    const pred1Started = deferred();
    const releasePred1 = deferred();
    let activeAgents = [curBuddy];

    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "classic"], ["vs.firstRunDone", "1"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: ${JSON.stringify(activeAgents)} });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams*", (route) => route.fulfill({ json: { revision: "4865-l1", teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const url = new URL(route.request().url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            if (id === curBuddy.id) {
              if (failCurTail) {
                return route.fulfill({ status: 502, json: { error: "Transient 502 during pred load" } });
              }
              return route.fulfill({ json: pageEntries(curEntries, { direction: "tail", limit: 60 }) });
            }
            if (id === predBuddy.id) {
              predCalls++;
              if (holdPred) {
                pred1Started.resolve();
                await releasePred1.promise;
                return route.fulfill({ json: pageEntries(predEntries, { direction: "tail", limit: 40 }) });
              }
              return route.fulfill({ json: pageEntries(predEntries, { direction: "tail", limit: 40 }) });
            }
            return route.fulfill({ json: { entries: [], hasOlder: false } });
          }
          if (pathname.endsWith("/runner/agents")) {
            const archived = url.searchParams.get("archived") === "1";
            return route.fulfill({ json: { enabled: true, agents: archived ? [predBuddy] : activeAgents } });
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
      ],
    });

    await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-buddy-2`);
    await page.getByText("LEGACY_CUR_ANSWER_4865").waitFor({ timeout: 5000 });
    await pred1Started.promise;

    // Trigger transient 502 on curBuddy while predecessor fetch #1 is still in flight -> cancels effect.
    failCurTail = true;
    await page.evaluate(() => window.__emitRunner({ kind: "connected" }));
    await page.locator(".tl-error").waitFor({ timeout: 5000 });

    // Resolve cancelled predecessor fetch #1 -> must be ignored while errored.
    holdPred = false;
    releasePred1.resolve();
    await page.waitForTimeout(1100); // past CATCHUP_COALESCE_MS (1000ms)
    assert.doesNotMatch(await page.locator(".timeline").innerText(), /LEGACY_PRED_ANSWER_4865/);
    const predCallsBeforeRecover = predCalls;

    // Recover curBuddy -> legacy predecessor MUST retry cleanly and render.
    failCurTail = false;
    await page.evaluate(() => window.__emitRunner({ kind: "connected" }));
    await page.getByText("LEGACY_PRED_ANSWER_4865").waitFor({ timeout: 5000 });
    assert.equal(predCalls, predCallsBeforeRecover + 1, "cancelled legacy predecessor fetch must retry exactly once");

    // Subsequent status update must NOT cause a duplicate predecessor fetch loop.
    activeAgents = [{ ...curBuddy, status: "running" }];
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), activeAgents);
    await page.waitForTimeout(300);
    assert.equal(predCalls, predCallsBeforeRecover + 1, "committed legacy predecessor must not trigger duplicate fetch loops");
  });
});

test("M1: in-flight P during A->B carry drop cannot skip A, reorder, or stall when B reaches start before P resolves, and preserves valid carry", { skip, timeout: 120_000 }, async (t) => {
  await mkdir(SHOTS_DIR, { recursive: true });
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };

  const leadP = { ...LEAD_0, id: "rn-m1-p", title: "(old) HubP" };
  const leadA = {
    ...LEAD_1,
    archivedAt: undefined,
    id: "rn-m1-a",
    title: "Overlord",
    status: "idle",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1", "vs.handoff-from": "rn-m1-p" },
  };
  const leadB = {
    ...LEAD_2_LONG,
    id: "rn-m1-b",
    title: "Overlord",
    status: "idle",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "2", "vs.handoff-from": "rn-m1-a" },
  };
  const leadC = {
    id: "rn-m1-c",
    title: "Overlord",
    status: "idle",
    createdAt: new Date(CUR_LATEST_MS + 60_000).toISOString(),
    model: "claude-opus-4-6",
    cwd: "/workspace/VibeSquad",
    provider: "claude",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "3", "vs.handoff-from": "rn-m1-b" },
  };

  const entriesP = toTimeline([
    { seq: 0, ts: PRED_BASE_MS - 3600_000, type: "input", owner: true, text: "M1_P_OWNER_MSG" },
    { seq: 1, ts: PRED_BASE_MS - 3599_000, type: "output", text: "M1_P_REPLY_MSG" },
    { seq: 2, ts: PRED_BASE_MS - 3598_000, type: "turn_done" },
  ]);
  const entriesA = toTimeline([
    { seq: 0, ts: PRED_BASE_MS, type: "input", owner: true, text: "M1_A_OWNER_MSG" },
    { seq: 1, ts: PRED_BASE_MS + 1000, type: "output", text: "M1_A_REPLY_MSG" },
    { seq: 2, ts: PRED_BASE_MS + 2000, type: "turn_done" },
  ]);
  const entriesB = toTimeline(buildLongCurrentEvents({ includeTailOwner: true }));
  const entriesC = toTimeline([
    { seq: 0, ts: CUR_LATEST_MS + 61_000, type: "input", owner: true, text: "M1_C_OWNER_MSG" },
    { seq: 1, ts: CUR_LATEST_MS + 62_000, type: "output", text: "M1_C_REPLY_MSG" },
    { seq: 2, ts: CUR_LATEST_MS + 63_000, type: "turn_done" },
  ]);

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let activeAgents = [leadA];
    let pCalls = 0;
    const pFirstStarted = deferred();
    const releasePFirst = deferred();
    let aPredCalls = 0;
    const aPredStarted = deferred();
    const releaseAPred = deferred();
    let holdA = false;

    const { page } = await openPage({
      url: null,
      contextOptions: {
        viewport: { width: 1280, height: 800 },
        colorScheme: "dark",
      },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: ${JSON.stringify(activeAgents)} });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams*", (route) => route.fulfill({ json: { revision: "4865-m1", teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const url = new URL(route.request().url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            const limit = Number(url.searchParams.get("limit") || "60");
            const direction = url.searchParams.get("direction") || "tail";
            const cursorSeq = parseCursorSeq(url);
            if (id === leadP.id) {
              pCalls++;
              if (pCalls === 1) {
                pFirstStarted.resolve();
                await releasePFirst.promise;
              }
              return route.fulfill({ json: pageEntries(entriesP, { direction, cursorSeq, limit }) });
            }
            if (id === leadA.id) {
              if (holdA && limit === 40) {
                aPredCalls++;
                aPredStarted.resolve();
                await releaseAPred.promise;
              }
              return route.fulfill({ json: pageEntries(entriesA, { direction, cursorSeq, limit }) });
            }
            if (id === leadB.id) {
              return route.fulfill({ json: pageEntries(entriesB, { direction, cursorSeq, limit }) });
            }
            if (id === leadC.id) {
              return route.fulfill({ json: pageEntries(entriesC, { direction, cursorSeq, limit }) });
            }
            return route.fulfill({ json: { entries: [], hasOlder: false } });
          }
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) {
            const id = decodeURIComponent(agMatch[1]);
            const map = { [leadP.id]: leadP, [leadA.id]: { ...leadA, status: "closed", labels: { ...leadA.labels, role: "former-lead" } }, [leadB.id]: leadB, [leadC.id]: leadC };
            return map[id] ? route.fulfill({ json: { agent: map[id], project: null } }) : route.fulfill({ status: 404, json: { error: "no such agent" } });
          }
          if (pathname.endsWith("/runner/agents")) {
            const archived = url.searchParams.get("archived") === "1";
            return route.fulfill({ json: { enabled: true, agents: archived ? [leadP] : activeAgents } });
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
      ],
    });

    await page.goto(`${baseUrl}/?team=vibesquad`, { waitUntil: "domcontentloaded" });
    const chat = page.locator("#shell-v2-overlord-chat");
    await chat.getByText("M1_A_REPLY_MSG").waitFor({ timeout: 5000 });
    // P's predecessor request is now in flight for A.
    await pFirstStarted.promise;

    // Live handoff A -> B (carries A, then B's tail returns hasMore=true and drops carry at Timeline:2210).
    holdA = true;
    activeAgents = [
      { ...leadA, status: "closed", labels: { ...leadA.labels, role: "former-lead" } },
      leadB,
    ];
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), activeAgents);
    await chat.getByText(CUR_LATEST_REPLY).waitFor({ timeout: 5000 });
    const tl = chat.locator(".timeline").first();
    assert.doesNotMatch(await tl.innerText(), /M1_A_REPLY_MSG|M1_P_REPLY_MSG/, "incomplete B tail must drop carried A and never show P");

    // Page B back to its start BEFORE stale P resolves!
    const loadOlderBtn = chat.getByTestId("tl-load-older-btn");
    for (let i = 0; i < 6; i++) {
      const text = await tl.innerText();
      if (text.includes(CUR_MID_REPLY)) break;
      if ((await loadOlderBtn.count()) === 0) break;
      await loadOlderBtn.click();
      await page.waitForTimeout(150);
    }
    await chat.getByText(CUR_MID_REPLY).waitFor({ timeout: 5000 });

    // B reached its start while stale P is still in flight -> must NOT stall! Must start fetching A.
    await aPredStarted.promise;
    assert.equal(aPredCalls, 1, "B reaching start must fetch A immediately without stalling on obsolete P");

    // Now release stale P from A's invalidated chain request -> must be ignored!
    releasePFirst.resolve();
    await page.waitForTimeout(250);
    assert.doesNotMatch(await tl.innerText(), /M1_P_REPLY_MSG/, "obsolete P response must not skip A or splice ahead of B");

    // Release A -> A renders ahead of B.
    releaseAPred.resolve();
    await chat.getByText("M1_A_REPLY_MSG").waitFor({ timeout: 5000 });

    // Click Load older messages -> loads P ahead of A -> contiguous P, A, B!
    await loadOlderBtn.waitFor({ state: "visible", timeout: 5000 });
    await loadOlderBtn.click();
    await chat.getByText("M1_P_REPLY_MSG").waitFor({ timeout: 5000 });

    const finalText = await tl.innerText();
    const idxP = finalText.indexOf("M1_P_REPLY_MSG");
    const idxA = finalText.indexOf("M1_A_REPLY_MSG");
    const idxBMid = finalText.indexOf(CUR_MID_REPLY);
    const idxBLatest = finalText.indexOf(CUR_LATEST_REPLY);
    assert.ok(idxP >= 0 && idxA > idxP && idxBMid > idxA && idxBLatest > idxBMid, `expected contiguous P < A < B order, got P=${idxP}, A=${idxA}, Bmid=${idxBMid}, Blatest=${idxBLatest}`);

    // Preserve valid carry: live handoff B -> C where C has hasOlder=false keeps P, A, B carried ahead of C.
    activeAgents = [
      { ...leadA, status: "closed", labels: { ...leadA.labels, role: "former-lead" } },
      { ...leadB, status: "closed", labels: { ...leadB.labels, role: "former-lead" } },
      leadC,
    ];
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), activeAgents);
    await chat.getByText("M1_C_REPLY_MSG").waitFor({ timeout: 5000 });
    const afterCarryText = await tl.innerText();
    assert.ok(
      afterCarryText.includes("M1_P_REPLY_MSG") &&
        afterCarryText.includes("M1_A_REPLY_MSG") &&
        afterCarryText.includes(CUR_LATEST_REPLY) &&
        afterCarryText.includes("M1_C_REPLY_MSG"),
      `valid carry into complete C must preserve P, A, B, C (P=${afterCarryText.includes("M1_P_REPLY_MSG")}, A=${afterCarryText.includes("M1_A_REPLY_MSG")}, B=${afterCarryText.includes(CUR_LATEST_REPLY)}, C=${afterCarryText.includes("M1_C_REPLY_MSG")})`,
    );
  });
});

test("UX: loadMore resets Loading on mounted live handoff and ignores stale older replies for wrong agent or cursor", { skip, timeout: 120_000 }, async (t) => {
  await mkdir(SHOTS_DIR, { recursive: true });
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };

  const leadA = {
    ...LEAD_2_LONG,
    id: "rn-lm-a",
    title: "Overlord",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1" },
  };
  const leadB = {
    ...LEAD_2_LONG,
    id: "rn-lm-b",
    title: "Overlord",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "2", "vs.handoff-from": "rn-lm-a" },
  };

  const buildTaggedLong = (tag) => {
    const events = [];
    const push = (ev, ts) => events.push({ ...ev, seq: events.length, ts });
    let clock = CUR_START_MS;
    const tick = (ms = 5_000) => (clock += ms);
    push({ type: "input", owner: true, text: `${tag}_OLDEST_OWNER` }, clock);
    push({ type: "output", text: `${tag}_OLDEST_REPLY` }, tick(2000));
    push({ type: "turn_done" }, tick(1000));
    for (let i = 1; i <= 28; i++) {
      push({ type: "input", senderId: `rn-w-${i}`, text: `${tag} update ${i}` }, tick(5000));
      push({ type: "tool", phase: "call", id: `${tag}-t-${i}`, name: "Bash", input: { command: `echo ${i}` } }, tick(500));
      push({ type: "tool", phase: "result", id: `${tag}-t-${i}`, output: "ok" }, tick(500));
      push({ type: "output", text: `${tag} ack ${i}` }, tick(500));
      push({ type: "turn_done" }, tick(500));
    }
    push({ type: "input", owner: true, text: `${tag}_TAIL_OWNER` }, CUR_LATEST_MS - 10_000);
    push({ type: "output", text: `${tag}_TAIL_REPLY` }, CUR_LATEST_MS);
    push({ type: "turn_done" }, CUR_LATEST_MS + 1000);
    return toTimeline(events);
  };

  const entriesA = buildTaggedLong("AGENT_A_LM");
  const entriesB = buildTaggedLong("AGENT_B_LM");
  const entriesBRewound = toTimeline([
    { seq: 0, ts: CUR_LATEST_MS + 5000, type: "input", owner: true, text: "AGENT_B_REWOUND_OWNER" },
    { seq: 1, ts: CUR_LATEST_MS + 6000, type: "output", text: "AGENT_B_REWOUND_REPLY" },
    { seq: 2, ts: CUR_LATEST_MS + 7000, type: "turn_done" },
  ]);

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let activeAgents = [leadA];
    const beforeAStarted = deferred();
    const releaseBeforeA = deferred();
    const beforeBStarted = deferred();
    const releaseBeforeB = deferred();
    let bRewound = false;

    const { page } = await openPage({
      url: null,
      contextOptions: {
        viewport: { width: 1280, height: 800 },
        colorScheme: "dark",
      },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: ${JSON.stringify(activeAgents)} });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams*", (route) => route.fulfill({ json: { revision: "4865-lm", teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const url = new URL(route.request().url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            const limit = Number(url.searchParams.get("limit") || "60");
            const direction = url.searchParams.get("direction") || "tail";
            const cursorSeq = parseCursorSeq(url);
            if (id === leadA.id) {
              if (direction === "before") {
                beforeAStarted.resolve();
                await releaseBeforeA.promise;
              }
              return route.fulfill({ json: pageEntries(entriesA, { direction, cursorSeq, limit }) });
            }
            if (id === leadB.id) {
              if (direction === "before") {
                beforeBStarted.resolve();
                await releaseBeforeB.promise;
                return route.fulfill({ json: pageEntries(entriesB, { direction, cursorSeq, limit }) });
              }
              if (bRewound) {
                return route.fulfill({ json: { entries: entriesBRewound, hasOlder: false, lastSeq: 2, startCursor: { epoch: "epoch-rewound", seq: 0 } } });
              }
              return route.fulfill({ json: pageEntries(entriesB, { direction, cursorSeq, limit }) });
            }
            return route.fulfill({ json: { entries: [], hasOlder: false } });
          }
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) {
            const id = decodeURIComponent(agMatch[1]);
            const map = { [leadA.id]: { ...leadA, status: "closed", labels: { ...leadA.labels, role: "former-lead" } }, [leadB.id]: leadB };
            return map[id] ? route.fulfill({ json: { agent: map[id], project: null } }) : route.fulfill({ status: 404, json: { error: "no such agent" } });
          }
          if (pathname.endsWith("/runner/agents")) return route.fulfill({ json: { enabled: true, agents: activeAgents } });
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
      ],
    });

    await page.goto(`${baseUrl}/?team=vibesquad`, { waitUntil: "domcontentloaded" });
    const chat = page.locator("#shell-v2-overlord-chat");
    await chat.getByText("AGENT_A_LM_TAIL_REPLY").waitFor({ timeout: 5000 });

    // Start loadMore on A, hold it in flight.
    const loadOlderBtn = chat.getByTestId("tl-load-older-btn");
    await loadOlderBtn.click();
    await beforeAStarted.promise;

    // Live handoff A -> B while A's loadMore is in flight (mounted AgentDrawer via handoffMountKey).
    activeAgents = [
      { ...leadA, status: "closed", labels: { ...leadA.labels, role: "former-lead" } },
      leadB,
    ];
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), activeAgents);
    await chat.getByText("AGENT_B_LM_TAIL_REPLY").waitFor({ timeout: 5000 });

    // B's load-older button MUST NOT be stuck in Loading… disabled state!
    await loadOlderBtn.waitFor({ state: "visible", timeout: 5000 });
    assert.equal(await loadOlderBtn.isDisabled(), false, "loadMore must reset loading state on agent/chain change");
    assert.doesNotMatch(await loadOlderBtn.innerText(), /Loading/i, "button must not stay stuck showing Loading…");

    // Release A's stale older page -> must NOT splice into B!
    releaseBeforeA.resolve();
    await page.waitForTimeout(250);
    const tl = chat.locator(".timeline").first();
    assert.doesNotMatch(await tl.innerText(), /AGENT_A_LM_OLDEST_REPLY/, "stale older reply for A must not splice into B");

    // Now test stale cursor on same agent B: start loadMore on B, then rewind B's epoch/cursor before before-page resolves.
    await loadOlderBtn.click();
    await beforeBStarted.promise;
    bRewound = true;
    await page.evaluate(() => window.__emitRunner({ kind: "connected" }));
    await chat.getByText("AGENT_B_REWOUND_REPLY").waitFor({ timeout: 5000 });

    // Release B's stale before-page (for old cursor) -> must NOT splice into rewound timeline!
    releaseBeforeB.resolve();
    await page.waitForTimeout(250);
    assert.doesNotMatch(await tl.innerText(), /AGENT_B_LM_OLDEST_REPLY/, "stale older reply for obsolete cursor must not splice into rewound timeline");
  });
});

test("phone 390x844 UX: error objects and rejections preserve history/cursor with retry affordance incl legacy predecessor, no loops", { skip, timeout: 120_000 }, async (t) => {
  await mkdir(SHOTS_DIR, { recursive: true });
  const curEntries = toTimeline(buildLongCurrentEvents({ includeTailOwner: true }));

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let beforeCalls = 0;
    const activeAgents = [LEAD_2_LONG];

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
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: ${JSON.stringify(activeAgents)} });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams*", (route) => route.fulfill({ json: { revision: "4865-err", teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const url = new URL(route.request().url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            const limit = Number(url.searchParams.get("limit") || "60");
            const direction = url.searchParams.get("direction") || "tail";
            const cursorSeq = parseCursorSeq(url);
            if (id === LEAD_2_LONG.id) {
              if (direction === "before") {
                beforeCalls++;
                if (beforeCalls === 1) {
                  // HTTP 200 error object (callTimeline resolves with { error }) — must NOT be misread as end of history!
                  return route.fulfill({ status: 200, json: { error: "Temporary older-page timeout" } });
                }
                if (beforeCalls === 2) {
                  // HTTP 502 rejection — must also preserve history/cursor with retry affordance!
                  return route.fulfill({ status: 502, json: { error: "VibeSquad server unreachable" } });
                }
                return route.fulfill({ json: pageEntries(curEntries, { direction, cursorSeq, limit }) });
              }
              return route.fulfill({ json: pageEntries(curEntries, { direction, cursorSeq, limit }) });
            }
            return route.fulfill({ json: { entries: [], hasOlder: false } });
          }
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) {
            const id = decodeURIComponent(agMatch[1]);
            return id === LEAD_2_LONG.id
              ? route.fulfill({ json: { agent: LEAD_2_LONG, project: null } })
              : route.fulfill({ status: 404, json: { error: "no such agent" } });
          }
          if (pathname.endsWith("/runner/agents")) return route.fulfill({ json: { enabled: true, agents: activeAgents } });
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
      ],
    });

    await page.goto(`${baseUrl}/?team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-cockpit").waitFor();
    await page.locator("#shell-v2-phone-tab-chat").tap();
    await page.getByText(CUR_LATEST_REPLY).waitFor({ timeout: 5000 });

    const loadOlderBtn = page.getByTestId("tl-load-older-btn");
    await loadOlderBtn.waitFor({ state: "visible", timeout: 5000 });

    // 1. HTTP 200 { error } payload must NOT be misread as end of history.
    await loadOlderBtn.click();
    await page.locator(".tl-error").waitFor({ timeout: 5000 });
    assert.match(await page.locator(".tl-error").innerText(), /Temporary older-page timeout/);
    assert.equal(await loadOlderBtn.count(), 1, "retry button must stay visible after 200 error payload");
    assert.equal(await loadOlderBtn.isDisabled(), false, "retry button must be enabled after 200 error payload");
    assert.ok((await page.locator(".timeline").first().innerText()).includes(CUR_LATEST_REPLY), "existing history preserved");
    await page.waitForTimeout(300);
    assert.equal(beforeCalls, 1, "must not auto-retry in a loop after error payload");

    // 2. HTTP 502 rejection must also preserve history/cursor and retry affordance without looping.
    await loadOlderBtn.click();
    await page.waitForTimeout(250);
    assert.match(await page.locator(".tl-error").innerText(), /VibeSquad server unreachable/);
    assert.equal(await loadOlderBtn.count(), 1, "retry button must stay visible after 502 rejection");
    assert.equal(await loadOlderBtn.isDisabled(), false);
    assert.equal(beforeCalls, 2, "must not auto-retry in a loop after rejection");

    // 3. Explicit retry succeeds, loads older messages, and clears error.
    for (let i = 0; i < 6; i++) {
      if ((await page.locator(".timeline").first().innerText()).includes(CUR_MID_REPLY)) break;
      if ((await loadOlderBtn.count()) === 0) break;
      await loadOlderBtn.click();
      await page.waitForTimeout(150);
    }
    await page.getByText(CUR_MID_REPLY).waitFor({ timeout: 5000 });
    assert.equal(await page.locator(".tl-error").count(), 0, "error clears after successful retry");

    await page.screenshot({ path: join(SHOTS_DIR, "phone-390x844-retry-recovery.png"), fullPage: false });
  });

  // Part 2: Legacy predecessor failure (HTTP 200 { error }) shows retry affordance, does not loop, and recovers on retry.
  const predBuddy = {
    id: "rn-legacy-err-1",
    title: "(old) Buddy",
    status: "closed",
    createdAt: new Date(PRED_BASE_MS).toISOString(),
    model: "claude-opus-4-6",
    cwd: "/workspace/VibeSquad",
    provider: "claude",
    labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" },
  };
  const curBuddy = {
    id: "rn-legacy-err-2",
    title: "Buddy",
    status: "idle",
    createdAt: new Date(CUR_LATEST_MS).toISOString(),
    model: "gpt-5.4",
    cwd: "/workspace/VibeSquad",
    provider: "codex",
    labels: {
      team: "vibesquad",
      lane: "vibesquad",
      role: "brainstorm",
      "vs.restarted-from": "rn-legacy-err-1",
      "vs.restart-reason": "provider-switch",
    },
  };
  const predEntries = toTimeline([
    { seq: 0, ts: PRED_BASE_MS, type: "input", owner: true, text: "LEGACY_ERR_PRED_Q" },
    { seq: 1, ts: PRED_BASE_MS + 1000, type: "output", text: "LEGACY_ERR_PRED_A" },
    { seq: 2, ts: PRED_BASE_MS + 2000, type: "turn_done" },
  ]);
  const curBuddyEntries = toTimeline([
    { seq: 0, ts: CUR_LATEST_MS, type: "input", owner: true, text: "LEGACY_ERR_CUR_Q" },
    { seq: 1, ts: CUR_LATEST_MS + 1000, type: "output", text: "LEGACY_ERR_CUR_A" },
    { seq: 2, ts: CUR_LATEST_MS + 2000, type: "turn_done" },
  ]);

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let predCalls = 0;
    const activeAgents = [curBuddy];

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
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "classic"], ["vs.firstRunDone", "1"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: ${JSON.stringify(activeAgents)} });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams*", (route) => route.fulfill({ json: { revision: "4865-lerr", teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const url = new URL(route.request().url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            if (id === curBuddy.id) {
              return route.fulfill({ json: pageEntries(curBuddyEntries, { direction: "tail", limit: 60 }) });
            }
            if (id === predBuddy.id) {
              predCalls++;
              if (predCalls === 1) {
                return route.fulfill({ status: 200, json: { error: "Legacy predecessor temporarily unavailable" } });
              }
              return route.fulfill({ json: pageEntries(predEntries, { direction: "tail", limit: 40 }) });
            }
            return route.fulfill({ json: { entries: [], hasOlder: false } });
          }
          if (pathname.endsWith("/runner/agents")) {
            const archived = url.searchParams.get("archived") === "1";
            return route.fulfill({ json: { enabled: true, agents: archived ? [predBuddy] : activeAgents } });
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
      ],
    });

    await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-legacy-err-2`);
    await page.getByText("LEGACY_ERR_CUR_A").waitFor({ timeout: 5000 });
    await page.locator(".tl-error").waitFor({ timeout: 5000 });
    assert.match(await page.locator(".tl-error").innerText(), /Legacy predecessor temporarily unavailable/);
    const retryBtn = page.getByTestId("tl-load-older-btn");
    await retryBtn.waitFor({ state: "visible", timeout: 5000 });
    assert.equal(await retryBtn.isDisabled(), false);
    await page.waitForTimeout(300);
    assert.equal(predCalls, 1, "failed legacy predecessor must not retry in a loop");

    await retryBtn.click();
    await page.getByText("LEGACY_ERR_PRED_A").waitFor({ timeout: 5000 });
    assert.equal(await page.locator(".tl-error").count(), 0, "error clears after legacy predecessor retry succeeds");
    assert.equal(predCalls, 2);

    await page.screenshot({ path: join(SHOTS_DIR, "phone-390x844-legacy-pred-retry.png"), fullPage: false });
  });
});

test("L1 phone 390x844: tail refresh cannot drop older-page Retry or start retry loops, and survives tail fail/recover", { skip, timeout: 120_000 }, async (t) => {
  await mkdir(SHOTS_DIR, { recursive: true });
  const curWithOwner = toTimeline(buildLongCurrentEvents({ includeTailOwner: true }));
  const curNoOwner = toTimeline(buildLongCurrentEvents({ includeTailOwner: false }));

  // Part A: owner-visible tail on 390x844 phone — older-page error + Retry must survive tail refresh (keep, merge, tail fail->recover).
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let entries = curWithOwner;
    let beforeCalls = 0;
    let tailCalls = 0;
    let failTail = false;
    let activeAgents = [LEAD_2_LONG];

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
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: ${JSON.stringify(activeAgents)} });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams*", (route) => route.fulfill({ json: { revision: "4904-l1a", teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const url = new URL(route.request().url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            const limit = Number(url.searchParams.get("limit") || "60");
            const direction = url.searchParams.get("direction") || "tail";
            const cursorSeq = parseCursorSeq(url);
            if (id === LEAD_2_LONG.id) {
              if (direction === "before") {
                beforeCalls++;
                if (beforeCalls === 1) {
                  return route.fulfill({ status: 200, json: { error: "Older page L1 timeout" } });
                }
                return route.fulfill({ json: pageEntries(entries, { direction, cursorSeq, limit }) });
              }
              tailCalls++;
              if (failTail) {
                return route.fulfill({ status: 502, json: { error: "Tail refresh 502" } });
              }
              return route.fulfill({ json: pageEntries(entries, { direction, cursorSeq, limit }) });
            }
            return route.fulfill({ json: { entries: [], hasOlder: false } });
          }
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) {
            const id = decodeURIComponent(agMatch[1]);
            return id === LEAD_2_LONG.id
              ? route.fulfill({ json: { agent: LEAD_2_LONG, project: null } })
              : route.fulfill({ status: 404, json: { error: "no such agent" } });
          }
          if (pathname.endsWith("/runner/agents")) return route.fulfill({ json: { enabled: true, agents: activeAgents } });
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
      ],
    });

    await page.goto(`${baseUrl}/?team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-cockpit").waitFor();
    await page.locator("#shell-v2-phone-tab-chat").tap();
    await page.getByText(CUR_LATEST_REPLY).waitFor({ timeout: 5000 });

    const loadOlderBtn = page.getByTestId("tl-load-older-btn");
    await loadOlderBtn.click();
    await page.locator(".tl-error").waitFor({ timeout: 5000 });
    assert.match(await page.locator(".tl-error").innerText(), /Older page L1 timeout/);
    assert.match(await loadOlderBtn.innerText(), /Retry loading older messages/);
    assert.equal(beforeCalls, 1);

    // 1. Tail refresh (same tail + reconnect catch-up) must NOT drop Retry or error banner.
    const tailBeforeKeep = tailCalls;
    await page.evaluate(() => window.__emitRunner({ kind: "connected" }));
    await page.waitForTimeout(300);
    assert.ok(tailCalls > tailBeforeKeep, "keep tail refresh must actually hit the tail route");
    assert.match(await page.locator(".tl-error").innerText(), /Older page L1 timeout/, "keep tail refresh must preserve older-page error");
    assert.match(await loadOlderBtn.innerText(), /Retry loading older messages/, "keep tail refresh must preserve Retry label");
    assert.equal(beforeCalls, 1, "keep tail refresh must not restart older-page retry loop");

    // 2. Tail merge (new reply arrives) + status transition must NOT drop Retry or error banner.
    entries = [
      ...entries,
      ...toTimeline([
        { seq: entries.length + 50, ts: CUR_LATEST_MS + 20_000, type: "output", text: "L1_LIVE_NEW_REPLY" },
        { seq: entries.length + 51, ts: CUR_LATEST_MS + 21_000, type: "turn_done" },
      ]),
    ];
    activeAgents = [{ ...LEAD_2_LONG, status: "running" }];
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), activeAgents);
    await page.getByText("L1_LIVE_NEW_REPLY").waitFor({ timeout: 5000 });
    await page.waitForTimeout(200);
    assert.match(await page.locator(".tl-error").innerText(), /Older page L1 timeout/, "merge tail refresh must preserve older-page error");
    assert.match(await loadOlderBtn.innerText(), /Retry loading older messages/, "merge tail refresh must preserve Retry label");
    assert.equal(beforeCalls, 1, "merge tail refresh must not restart older-page retry loop");

    // 3. Tail error while older-page error is active -> tail error displays; when tail recovers, older-page error & Retry remain!
    await page.waitForTimeout(1100); // past CATCHUP_COALESCE_MS so connected catch-up is not coalesced
    failTail = true;
    const tailBeforeFail = tailCalls;
    await page.evaluate(() => window.__emitRunner({ kind: "connected" }));
    await page.waitForFunction(() => /Tail refresh 502/.test(document.querySelector(".tl-error")?.textContent || ""), null, { timeout: 5000 });
    assert.ok(tailCalls > tailBeforeFail, "tail 502 refresh must actually hit the tail route");
    failTail = false;
    await page.waitForTimeout(1100); // past CATCHUP_COALESCE_MS
    const tailBeforeRecover = tailCalls;
    await page.evaluate(() => window.__emitRunner({ kind: "connected" }));
    await page.waitForFunction(() => /Older page L1 timeout/.test(document.querySelector(".tl-error")?.textContent || ""), null, { timeout: 5000 });
    assert.ok(tailCalls > tailBeforeRecover, "tail recovery refresh must actually hit the tail route");
    assert.match(await loadOlderBtn.innerText(), /Retry loading older messages/, "Retry must survive tail fail -> recover");
    assert.equal(beforeCalls, 1);

    // 4. Explicit Retry succeeds and clears older-page error.
    for (let i = 0; i < 6; i++) {
      if ((await page.locator(".timeline").first().innerText()).includes(CUR_MID_REPLY)) break;
      if ((await loadOlderBtn.count()) === 0) break;
      await loadOlderBtn.click();
      await page.waitForTimeout(150);
    }
    await page.getByText(CUR_MID_REPLY).waitFor({ timeout: 5000 });
    assert.equal(await page.locator(".tl-error").count(), 0, "explicit retry clears older-page error");
  });

  // Part B: autoPageForOwner active (no owner message in tail) — tail refresh after older-page failure must NOT start auto-retry loop.
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let entries = curNoOwner;
    let beforeCalls = 0;
    let tailCalls = 0;
    let activeAgents = [LEAD_2_LONG];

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
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: ${JSON.stringify(activeAgents)} });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams*", (route) => route.fulfill({ json: { revision: "4904-l1b", teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const url = new URL(route.request().url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            const limit = Number(url.searchParams.get("limit") || "60");
            const direction = url.searchParams.get("direction") || "tail";
            const cursorSeq = parseCursorSeq(url);
            if (id === LEAD_2_LONG.id) {
              if (direction === "before") {
                beforeCalls++;
                if (beforeCalls === 1) {
                  return route.fulfill({ status: 502, json: { error: "Older autopage 502" } });
                }
                return route.fulfill({ json: pageEntries(entries, { direction, cursorSeq, limit }) });
              }
              tailCalls++;
              return route.fulfill({ json: pageEntries(entries, { direction, cursorSeq, limit }) });
            }
            return route.fulfill({ json: { entries: [], hasOlder: false } });
          }
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) {
            const id = decodeURIComponent(agMatch[1]);
            return id === LEAD_2_LONG.id
              ? route.fulfill({ json: { agent: LEAD_2_LONG, project: null } })
              : route.fulfill({ status: 404, json: { error: "no such agent" } });
          }
          if (pathname.endsWith("/runner/agents")) return route.fulfill({ json: { enabled: true, agents: activeAgents } });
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
      ],
    });

    await page.goto(`${baseUrl}/?team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-cockpit").waitFor();
    await page.locator("#shell-v2-phone-tab-chat").tap();
    await page.locator(".tl-error").waitFor({ timeout: 5000 });
    assert.match(await page.locator(".tl-error").innerText(), /Older autopage 502/);
    assert.equal(beforeCalls, 1, "autoPageForOwner stops after first older-page error");

    // Trigger tail refresh via reconnect + status transition: MUST NOT re-trigger autoPageForOwner retry loop!
    await page.waitForTimeout(1100);
    const tailBeforeReconnect = tailCalls;
    await page.evaluate(() => window.__emitRunner({ kind: "connected" }));
    await page.waitForTimeout(300);
    assert.ok(tailCalls > tailBeforeReconnect, "reconnect catch-up must actually hit the tail route");
    const tailBeforeStatus = tailCalls;
    activeAgents = [{ ...LEAD_2_LONG, status: "running" }];
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), activeAgents);
    await page.waitForTimeout(400);
    assert.ok(tailCalls > tailBeforeStatus, "status transition refresh must actually hit the tail route");
    assert.equal(beforeCalls, 1, "tail refresh must NOT trigger autoPageForOwner retry loop");
    assert.match(await page.locator(".tl-error").innerText(), /Older autopage 502/);
    assert.match(await page.getByTestId("tl-load-older-btn").innerText(), /Retry loading older messages/);
  });
});

test("L2: trimmed lead with hasMore handing off behind older segments keeps all history pageable in order without stale carry, gaps, or duplicates", { skip, timeout: 120_000 }, async (t) => {
  const lead0 = {
    ...LEAD_0,
    id: "rn-l2-0",
    title: "(old) L2-0",
    labels: { team: "vibesquad", lane: "vibesquad", role: "former-lead", ord: "0" },
  };
  const lead1Live = {
    ...LEAD_1,
    id: "rn-l2-1",
    title: "Overlord",
    status: "idle",
    archivedAt: undefined,
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1", "vs.handoff-from": "rn-l2-0" },
  };
  const lead1Retired = {
    ...lead1Live,
    title: "(old) L2-1",
    status: "closed",
    archivedAt: new Date(CUR_LATEST_MS).toISOString(),
    labels: { ...lead1Live.labels, role: "former-lead" },
  };
  const lead2 = {
    ...LEAD_2_LONG,
    id: "rn-l2-2",
    title: "Overlord",
    status: "idle",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "2", "vs.handoff-from": "rn-l2-1" },
  };

  const entries0 = toTimeline([
    { seq: 0, ts: PRED_BASE_MS - 3600_000, type: "input", owner: true, text: "L2_LEAD0_EARLY_OWNER" },
    { seq: 1, ts: PRED_BASE_MS - 3599_000, type: "output", text: "L2_LEAD0_LATE_REPLY" },
    { seq: 2, ts: PRED_BASE_MS - 3598_000, type: "turn_done" },
  ]);

  // Build lead-1 short initial list (5 entries) and grown list (> MAX_TIMELINE_ENTRIES = 1200) so commitTailSnapshot trims it.
  // Entries 0..1 hold L2_LEAD1_TRIMMED_OWNER / REPLY which get trimmed off the front when 1205+ rows land.
  const lead1Events = [];
  const push1 = (ev, ts) => lead1Events.push({ ...ev, seq: lead1Events.length, ts });
  let clock = PRED_BASE_MS;
  push1({ type: "input", text: "You are ★ HUB ord1, the successor lead for lane `vibesquad` (handoff trigger=cap from rn-l2-0)." }, clock);
  push1({ type: "turn_done" }, (clock += 1000));
  push1({ type: "input", owner: true, text: "L2_LEAD1_TRIMMED_OWNER" }, (clock += 1000));
  push1({ type: "output", text: "L2_LEAD1_TRIMMED_REPLY" }, (clock += 1000));
  push1({ type: "turn_done" }, (clock += 1000));
  const lead1ShortEntries = toTimeline(lead1Events);

  // Add 1210 backstage agent notes (fold into 1 collapsed button in DOM, exceed MAX_TIMELINE_ENTRIES=1200).
  for (let i = 1; i <= 1210; i++) {
    push1({ type: "input", senderId: "rn-trim-bot", text: `Trim noise ${i}` }, (clock += 100));
    push1({ type: "turn_done" }, (clock += 10));
  }
  push1({ type: "input", owner: true, text: "L2_LEAD1_KEPT_OWNER" }, (clock += 1000));
  push1({ type: "output", text: "L2_LEAD1_KEPT_REPLY" }, (clock += 1000));
  push1({ type: "turn_done" }, (clock += 1000));
  const lead1GrownEntries = toTimeline(lead1Events);
  assert.ok(lead1GrownEntries.length > 1205, `expected >1205 entries, got ${lead1GrownEntries.length}`);

  const entries2 = toTimeline([
    { seq: 0, ts: CUR_LATEST_MS, type: "input", text: "You are ★ HUB ord2, the successor lead for lane `vibesquad` (handoff trigger=cap from rn-l2-1)." },
    { seq: 1, ts: CUR_LATEST_MS + 1000, type: "input", owner: true, text: "L2_LEAD2_OWNER" },
    { seq: 2, ts: CUR_LATEST_MS + 2000, type: "output", text: "L2_LEAD2_REPLY" },
    { seq: 3, ts: CUR_LATEST_MS + 3000, type: "turn_done" },
  ]);

  // Part A: desktop live handoff (mounted handoffMountKey) — lead-1 loads lead-0, gets trimmed (hasMore=true), hands off to lead-2.
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let activeAgents = [lead1Live];
    let lead1Grown = false;
    let archivedAgents = [lead0];

    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
      defaultTimeout: 12_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: ${JSON.stringify(activeAgents)} });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams*", (route) => route.fulfill({ json: { revision: "4904-l2a", teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const url = new URL(route.request().url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            const direction = url.searchParams.get("direction") || "tail";
            const limit = Number(url.searchParams.get("limit") || "60");
            const cursorSeq = parseCursorSeq(url);
            if (id === lead0.id) {
              return route.fulfill({ json: pageEntries(entries0, { direction, cursorSeq, limit }) });
            }
            if (id === lead1Live.id) {
              if (!lead1Grown) {
                return route.fulfill({ json: pageEntries(lead1ShortEntries, { direction, cursorSeq, limit }) });
              }
              if (direction === "tail") {
                // Return > MAX_TIMELINE_ENTRIES rows in one authoritative tail response so commitTailSnapshot trims front and sets hasMore=true.
                return route.fulfill({
                  json: {
                    entries: lead1GrownEntries,
                    hasOlder: false,
                    lastSeq: lead1GrownEntries.at(-1).seqEnd ?? lead1GrownEntries.at(-1).seqStart,
                    startCursor: { epoch: "runner", seq: lead1GrownEntries[0].seqStart },
                  },
                });
              }
              return route.fulfill({ json: pageEntries(lead1GrownEntries, { direction, cursorSeq, limit }) });
            }
            if (id === lead2.id) {
              return route.fulfill({ json: pageEntries(entries2, { direction, cursorSeq, limit }) });
            }
            return route.fulfill({ json: { entries: [], hasOlder: false } });
          }
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) {
            const id = decodeURIComponent(agMatch[1]);
            const map = { [lead0.id]: lead0, [lead1Live.id]: lead1Retired, [lead2.id]: lead2 };
            return map[id] ? route.fulfill({ json: { agent: map[id], project: null } }) : route.fulfill({ status: 404, json: { error: "no such agent" } });
          }
          if (pathname.endsWith("/runner/agents")) {
            const archived = url.searchParams.get("archived") === "1";
            return route.fulfill({ json: { enabled: true, agents: archived ? archivedAgents : activeAgents } });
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
      ],
    });

    await page.goto(`${baseUrl}/?team=vibesquad`, { waitUntil: "domcontentloaded" });
    const chat = page.locator("#shell-v2-overlord-chat");
    const tl = chat.locator(".timeline").first();

    // 1. lead-1 loads short tail and fetches lead-0 into predSegments.
    await chat.getByText("L2_LEAD1_TRIMMED_REPLY").waitFor({ timeout: 5000 });
    await chat.getByText("L2_LEAD0_LATE_REPLY").waitFor({ timeout: 5000 });

    // 2. lead-1 grows past MAX_TIMELINE_ENTRIES -> trimmed, hasMore flips true, lead-0 hidden.
    lead1Grown = true;
    await page.evaluate(() => window.__emitRunner({ kind: "connected" }));
    await chat.getByText("L2_LEAD1_KEPT_REPLY").waitFor({ timeout: 8000 });
    assert.doesNotMatch(await tl.innerText(), /L2_LEAD0_LATE_REPLY/, "trimmed lead-1 must hide older lead-0");
    assert.doesNotMatch(await tl.innerText(), /L2_LEAD1_TRIMMED_REPLY/, "lead-1 oldest entries were trimmed");
    await chat.getByTestId("tl-load-older-btn").waitFor({ state: "visible", timeout: 5000 });

    // 3. Live handoff: trimmed lead-1 (hasMore=true, stale lead-0 still in predSegments) -> lead-2 (hasMore=false).
    activeAgents = [lead2];
    archivedAgents = [lead0, lead1Retired];
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), activeAgents);
    await chat.getByText("L2_LEAD2_REPLY").waitFor({ timeout: 5000 });
    await page.waitForTimeout(200);

    const afterHandoff = await tl.innerText();
    assert.doesNotMatch(afterHandoff, /L2_LEAD0_LATE_REPLY/, "stale lead-0 must NOT be carried ahead of trimmed lead-1");
    assert.match(afterHandoff, /L2_LEAD1_KEPT_REPLY/, "trimmed lead-1 visible tail kept across handoff");
    assert.match(afterHandoff, /L2_LEAD2_REPLY/, "lead-2 reply visible");

    // 4. Load older pages back through trimmed lead-1 FIRST (restoring L2_LEAD1_TRIMMED_REPLY), then lead-0!
    const loadOlderBtn = chat.getByTestId("tl-load-older-btn");
    await loadOlderBtn.waitFor({ state: "visible", timeout: 5000 });
    await loadOlderBtn.click();
    await chat.getByText("L2_LEAD1_TRIMMED_REPLY").waitFor({ timeout: 5000 });
    assert.doesNotMatch(await tl.innerText(), /L2_LEAD0_LATE_REPLY/, "lead-1 missing prefix loads before lead-0");

    await loadOlderBtn.waitFor({ state: "visible", timeout: 5000 });
    await loadOlderBtn.click();
    await chat.getByText("L2_LEAD0_LATE_REPLY").waitFor({ timeout: 5000 });

    const finalText = await tl.innerText();
    const i0 = finalText.indexOf("L2_LEAD0_LATE_REPLY");
    const i1Trim = finalText.indexOf("L2_LEAD1_TRIMMED_REPLY");
    const i1Kept = finalText.indexOf("L2_LEAD1_KEPT_REPLY");
    const i2 = finalText.indexOf("L2_LEAD2_REPLY");
    assert.ok(i0 >= 0 && i0 < i1Trim && i1Trim < i1Kept && i1Kept < i2, `unexpected order: ${[i0, i1Trim, i1Kept, i2]}`);
    assert.equal(finalText.split("L2_LEAD0_LATE_REPLY").length - 1, 1, "no duplicate lead-0");
    assert.equal(finalText.split("L2_LEAD1_TRIMMED_REPLY").length - 1, 1, "no duplicate lead-1 trimmed");
    assert.equal(finalText.split("L2_LEAD1_KEPT_REPLY").length - 1, 1, "no duplicate lead-1 kept");
    assert.equal(finalText.split("L2_LEAD2_REPLY").length - 1, 1, "no duplicate lead-2");
    assert.equal(await loadOlderBtn.count(), 0, "load older disappears once full chain is loaded");
  });

  // Part B: 390x844 phone viewport cold remount into lead-2 behind trimmed lead-1 (hasOlder=true) -> lead-0.
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const activeAgents = [lead2];
    const archivedAgents = [lead0, lead1Retired];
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
              window.__emitRunner({ kind: "roster", agents: ${JSON.stringify(activeAgents)} });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams*", (route) => route.fulfill({ json: { revision: "4904-l2b", teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const url = new URL(route.request().url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            const direction = url.searchParams.get("direction") || "tail";
            const limit = Number(url.searchParams.get("limit") || "60");
            const cursorSeq = parseCursorSeq(url);
            if (id === lead0.id) return route.fulfill({ json: pageEntries(entries0, { direction, cursorSeq, limit }) });
            if (id === lead1Live.id) return route.fulfill({ json: pageEntries(lead1GrownEntries, { direction, cursorSeq, limit }) });
            if (id === lead2.id) return route.fulfill({ json: pageEntries(entries2, { direction, cursorSeq, limit }) });
            return route.fulfill({ json: { entries: [], hasOlder: false } });
          }
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) {
            const id = decodeURIComponent(agMatch[1]);
            const map = { [lead0.id]: lead0, [lead1Live.id]: lead1Retired, [lead2.id]: lead2 };
            return map[id] ? route.fulfill({ json: { agent: map[id], project: null } }) : route.fulfill({ status: 404, json: { error: "no such agent" } });
          }
          if (pathname.endsWith("/runner/agents")) {
            const archived = url.searchParams.get("archived") === "1";
            return route.fulfill({ json: { enabled: true, agents: archived ? archivedAgents : activeAgents } });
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
      ],
    });

    await page.goto(`${baseUrl}/?team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-cockpit").waitFor();
    await page.locator("#shell-v2-phone-tab-chat").tap();
    await page.getByText("L2_LEAD2_REPLY").waitFor({ timeout: 5000 });
    await page.getByText("L2_LEAD1_KEPT_REPLY").waitFor({ timeout: 5000 });
    assert.doesNotMatch(await page.locator(".timeline").first().innerText(), /L2_LEAD0_LATE_REPLY/);

    const loadOlderBtn = page.getByTestId("tl-load-older-btn");
    for (let i = 0; i < 25; i++) {
      const txt = await page.locator(".timeline").first().innerText();
      if (txt.includes("L2_LEAD0_LATE_REPLY") && txt.includes("L2_LEAD1_TRIMMED_REPLY")) break;
      if ((await loadOlderBtn.count()) === 0) break;
      if (await loadOlderBtn.isDisabled()) {
        await page.waitForTimeout(100);
        continue;
      }
      await loadOlderBtn.click();
      await page.waitForTimeout(100);
    }
    const finalText = await page.locator(".timeline").first().innerText();
    const i0 = finalText.indexOf("L2_LEAD0_LATE_REPLY");
    const i1Trim = finalText.indexOf("L2_LEAD1_TRIMMED_REPLY");
    const i1Kept = finalText.indexOf("L2_LEAD1_KEPT_REPLY");
    const i2 = finalText.indexOf("L2_LEAD2_REPLY");
    assert.ok(i0 >= 0 && i0 < i1Trim && i1Trim < i1Kept && i1Kept < i2, `phone order mismatch: ${[i0, i1Trim, i1Kept, i2]}`);
  });
});
