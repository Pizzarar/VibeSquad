// idea-4952 / idea-4865: Classic desktop Overlord timeline gap & predecessor continuity (~830x1290).
// Verifies:
// 1. Tail refresh / status refresh / reconnect with a non-overlapping seq gap and hasOlder: false
//    MUST NOT silently join old rows to current tail (no false adjacency across missing history).
// 2. When `before` bridge fetch returns empty [] or non-overlapping hasOlder: false (both during
//    applyTailPage and manual fillGap), the gap banner MUST stay visible until history actually bridges.
// 3. When history later becomes available and overlaps, Retry bridges cleanly in order with zero dupes.
// 4. Strictly contiguous tail refresh (nextFirstSeq === prevMax + 1) with hasOlder: false joins cleanly
//    with no spurious gap banner.
// 5. Cold mount of long session (hasOlder: true) opens at current tail, never splices predecessor early,
//    pages older in exact order, and survives status refresh / reconnect.
// 6. Legitimate short contiguous session (hasOlder: false) opens at current tail, keeps tool & agent-update
//    grouping intact, keeps predecessor reachable in order above handoff pickup, and does not reorder by clock.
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

const SHOTS_DIR =
  process.env.VS_TEST_SHOTS_DIR || join(homedir(), ".cache", "vs-test-tmp", "idea-4952-shots");

const teams = [
  {
    id: "vibesquad",
    name: "VibeSquad",
    color: "#9b72e8",
    paths: ["VibeSquad"],
    lanes: [{ id: "vibesquad", name: "Overlord", hub: true, paths: ["VibeSquad"] }],
  },
];

// Synthetic timestamps matching Jan 1 6:30 PM ET scenario (EST = UTC-5).
const PRED_BASE_MS = Date.parse("2027-01-01T03:00:00.000Z"); // Dec 31 10:00 PM ET
const PICKUP_MS = Date.parse("2027-01-01T03:06:00.000Z"); // Dec 31 10:06 PM ET
const CUR_553_MS = Date.parse("2027-01-01T22:53:00.000Z"); // Jan 1 5:53 PM ET
const CUR_556_MS = Date.parse("2027-01-01T22:56:00.000Z"); // Jan 1 5:56 PM ET
const CUR_627_MS = Date.parse("2027-01-01T23:27:00.000Z"); // Jan 1 6:27 PM ET

const OLD_OWNER_1001 = "OLD_1001_OWNER: can we check that older cleanup batch?";
const CUR_MSG_553 = "CUR_553_REPLY: current afternoon status ready.";
const CUR_MSG_556 = "CUR_556_OWNER: keep going on the timing checks.";
const CUR_MSG_627 = "CUR_627_REPLY: latest Overlord reply at 6:27 PM ET.";
const GAP_BRIDGE_OWNER = "BRIDGE_OWNER_MSG: missing overnight instruction recovered.";
const GAP_BRIDGE_REPLY = "BRIDGE_REPLY_MSG: overnight instruction acknowledged.";

const LEAD_1 = {
  id: "rn-lead-1",
  title: "(old) Hub1",
  status: "closed",
  archivedAt: new Date(PICKUP_MS).toISOString(),
  createdAt: new Date(PRED_BASE_MS - 3600_000).toISOString(),
  model: "claude-opus-4-6",
  cwd: "/workspace/VibeSquad",
  provider: "claude",
  labels: { team: "vibesquad", lane: "vibesquad", role: "former-lead", ord: "1" },
};

const LEAD_2 = {
  id: "rn-lead-2",
  title: "Overlord",
  status: "idle",
  createdAt: new Date(PICKUP_MS).toISOString(),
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
  push({ type: "input", owner: true, text: OLD_OWNER_1001 }, Date.parse("2027-01-01T03:01:00.000Z"));
  for (let i = 1; i <= 22; i++) {
    push({ type: "tool", phase: "call", id: `p2-${i}`, name: "Bash", input: { command: `echo post ${i}` } }, Date.parse("2027-01-01T03:01:10.000Z") + i * 1000);
    push({ type: "tool", phase: "result", id: `p2-${i}`, output: "ok" }, Date.parse("2027-01-01T03:01:10.000Z") + i * 1000 + 200);
  }
  push({ type: "turn_done" }, Date.parse("2027-01-01T03:05:00.000Z"));
  return events;
}

function buildLead2EarlyAndTailEvents({ gapTurns = 30 } = {}) {
  const events = [];
  const push = (ev, ts) => events.push({ ...ev, seq: events.length, ts });
  let clock = PICKUP_MS;
  const tick = (ms = 5_000) => (clock += ms);

  push(
    {
      type: "input",
      text: "You are ★ HUB ord2, the successor lead for lane `vibesquad` (handoff trigger=cap from rn-lead-1).",
    },
    clock,
  );
  push({ type: "turn_done" }, tick(2_000));

  // 21 routine agent updates right after 10:06 PM ET pickup.
  for (let i = 1; i <= 21; i++) {
    push({ type: "input", senderId: `rn-upd-${i}`, text: `Overnight check-in ${i}` }, tick(20_000));
    push({ type: "output", text: `Ack ${i}.` }, tick(2_000));
    push({ type: "turn_done" }, tick(1_000));
  }
  const earlyEndSeq = events.length - 1;

  // Missing intervening overnight stretch (when gapTurns > 0).
  const gapStartSeq = events.length;
  for (let i = 1; i <= gapTurns; i++) {
    if (i === Math.floor(gapTurns / 2)) {
      push({ type: "input", owner: true, text: GAP_BRIDGE_OWNER }, tick(60_000));
      push({ type: "output", text: GAP_BRIDGE_REPLY }, tick(5_000));
      push({ type: "turn_done" }, tick(1_000));
    } else {
      push({ type: "input", senderId: `rn-gap-${i}`, text: `Gap update ${i}` }, tick(60_000));
      push({ type: "tool", phase: "call", id: `g-${i}`, name: "Bash", input: { command: `echo gap ${i}` } }, tick(1_000));
      push({ type: "tool", phase: "result", id: `g-${i}`, output: "ok" }, tick(1_000));
      push({ type: "output", text: `Gap ack ${i}.` }, tick(1_000));
      push({ type: "turn_done" }, tick(1_000));
    }
  }
  const tailStartSeq = events.length;

  // Current 5:53 PM, 5:56 PM, 11 agent updates, 6:27 PM.
  push({ type: "output", text: CUR_MSG_553 }, CUR_553_MS);
  push({ type: "turn_done" }, CUR_553_MS + 1_000);
  push({ type: "input", owner: true, text: CUR_MSG_556 }, CUR_556_MS);
  push({ type: "turn_done" }, CUR_556_MS + 1_000);
  for (let i = 1; i <= 11; i++) {
    push({ type: "input", senderId: `rn-late-${i}`, text: `Late update ${i}` }, CUR_556_MS + i * 20_000);
    push({ type: "output", text: `Late ack ${i}.` }, CUR_556_MS + i * 20_000 + 2_000);
    push({ type: "turn_done" }, CUR_556_MS + i * 20_000 + 3_000);
  }
  push({ type: "output", text: CUR_MSG_627 }, CUR_627_MS);
  push({ type: "turn_done" }, CUR_627_MS + 1_000);

  const all = toTimeline(events);
  const early = all.filter((e) => (e.seqStart ?? 0) <= earlyEndSeq);
  const tail = all.filter((e) => (e.seqStart ?? 0) >= tailStartSeq);
  return { all, early, tail, earlyEndSeq, gapStartSeq, tailStartSeq };
}

function parseCursorSeq(url) {
  const raw = url.searchParams.get("cursor") ?? url.searchParams.get("before");
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "number" ? parsed : parsed?.seq;
  } catch {
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }
}

function pageEntries(all, { direction = "tail", cursorSeq, limit = 60 }) {
  const eligible =
    direction === "before" && typeof cursorSeq === "number"
      ? all.filter((e) => (e.seqStart ?? 0) < cursorSeq)
      : all;
  const slice = eligible.slice(Math.max(0, eligible.length - limit));
  const first = slice[0];
  return {
    entries: slice,
    hasOlder: eligible.length > slice.length,
    lastSeq: all.reduce((m, e) => Math.max(m, e.seqEnd ?? e.seqStart ?? -1), -1),
    startCursor: first ? { epoch: "runner", seq: first.seqStart } : null,
  };
}

function classicInit(initialAgents) {
  return `
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.vibeMigratedNormal", "1");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.shell", "classic");
    localStorage.setItem("vs.skin", "off");
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "dark", "app.vibe": "boring", "chat.collapseToolCalls": true }));
    window.__sseSources = [];
    window.EventSource = class {
      constructor(url) {
        this.url = url;
        window.__sseSources.push(this);
        window.__emitRunner = (ev) => {
          for (const es of window.__sseSources) es.onmessage?.({ data: JSON.stringify(ev) });
        };
        setTimeout(() => {
          this.onopen?.();
          this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(initialAgents)} }) });
        }, 0);
      }
      close() {}
    };
  `;
}

function baseRoutes({ activeAgentsRef, archivedAgentsRef, timelineHandler }) {
  return [
    ["**/api/teams*", (route) => route.fulfill({ json: { revision: "4952-test", teams, folders: [] } })],
    [/\/__vibesquad\//, async (route) => {
      const url = new URL(route.request().url());
      const { pathname } = url;
      const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
      if (tlMatch) return timelineHandler(route, decodeURIComponent(tlMatch[1]), url);
      const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
      if (agMatch) {
        const id = decodeURIComponent(agMatch[1]);
        const ag = [...activeAgentsRef(), ...archivedAgentsRef()].find((a) => a.id === id) ?? null;
        return ag
          ? route.fulfill({ json: { agent: ag, project: null } })
          : route.fulfill({ status: 404, json: { error: "no such agent" } });
      }
      if (pathname.endsWith("/runner/agents")) {
        const archived = url.searchParams.get("archived") === "1";
        return route.fulfill({ json: { enabled: true, agents: archived ? archivedAgentsRef() : activeAgentsRef() } });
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
  ];
}

async function openClassicOverlord(page, baseUrl) {
  await page.goto(`${baseUrl}/?team=vibesquad`);
  // Click into the Overlord chat if Classic opens on project view.
  const chatCol = page.getByTestId("boring-chat-column");
  if (!(await chatCol.isVisible().catch(() => false))) {
    const overlordBtn = page.getByRole("button", { name: /Overlord/i }).first();
    if (await overlordBtn.isVisible().catch(() => false)) {
      await overlordBtn.click();
    }
  }
  await chatCol.waitFor({ state: "visible", timeout: 12_000 });
  const tl = chatCol.locator(".timeline");
  await tl.waitFor({ state: "visible", timeout: 12_000 });
  return { chatCol, tl };
}

test("Classic desktop ~830x1290: non-overlapping tail refresh with hasOlder:false shows gap banner instead of silent false adjacency, and recovers when history bridges", { skip, timeout: 120_000 }, async (t) => {
  const predEntries = toTimeline(buildPredEvents());
  const { all, early, tail } = buildLead2EarlyAndTailEvents({ gapTurns: 30 });
  assert.ok(tail[0].seqStart > early.at(-1).seqEnd + 1, "synthetic gap must skip real seq numbers");

  let phase = "early"; // "early" -> "tail_gap_no_older" -> "bridged"
  let beforeCalls = 0;

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const active = [LEAD_2];
    const archived = [LEAD_1];
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 830, height: 1290 }, colorScheme: "dark" },
      defaultTimeout: 12_000,
      initScript: classicInit(active),
      routeHandlers: baseRoutes({
        activeAgentsRef: () => active,
        archivedAgentsRef: () => archived,
        timelineHandler: (route, id, url) => {
          const direction = url.searchParams.get("direction") || "tail";
          const cursorSeq = parseCursorSeq(url);
          const limit = Number(url.searchParams.get("limit") || 60);
          if (id === LEAD_1.id) {
            return route.fulfill({ json: pageEntries(predEntries, { direction, cursorSeq, limit }) });
          }
          if (direction === "before") {
            beforeCalls++;
            if (phase === "tail_gap_no_older") {
              // Simulate missing/unavailable intervening history: empty response with hasOlder: false.
              return route.fulfill({
                json: { entries: [], hasOlder: false, startCursor: null, lastSeq: tail.at(-1).seqEnd },
              });
            }
            return route.fulfill({ json: pageEntries(all, { direction, cursorSeq, limit }) });
          }
          if (phase === "early") {
            return route.fulfill({
              json: {
                entries: early,
                hasOlder: false,
                lastSeq: early.at(-1).seqEnd,
                startCursor: { epoch: "runner", seq: early[0].seqStart },
              },
            });
          }
          if (phase === "tail_gap_no_older") {
            // Current tail arrives with a large seq jump AND falsely/unexpectedly says hasOlder: false.
            return route.fulfill({
              json: {
                entries: tail,
                hasOlder: false,
                lastSeq: tail.at(-1).seqEnd,
                startCursor: { epoch: "runner", seq: tail[0].seqStart },
              },
            });
          }
          return route.fulfill({ json: pageEntries(all, { direction, cursorSeq, limit }) });
        },
      }),
    });

    const { chatCol, tl } = await openClassicOverlord(page, baseUrl);
    await chatCol.getByText(OLD_OWNER_1001).waitFor({ state: "visible", timeout: 10_000 });
    await chatCol.getByTestId("tl-handoff-pickup").waitFor({ state: "visible", timeout: 10_000 });

    const box = await chatCol.boundingBox();
    console.log("Classic chat column box:", box);

    // Trigger status refresh / reconnect returning non-overlapping tail with hasOlder: false.
    phase = "tail_gap_no_older";
    await page.evaluate((updated) => {
      window.__emitRunner({ kind: "roster", agents: [updated] });
    }, { ...LEAD_2, status: "running" });

    await chatCol.getByText(CUR_MSG_627).waitFor({ state: "attached", timeout: 10_000 });
    await page.waitForTimeout(250);

    await mkdir(SHOTS_DIR, { recursive: true });
    await page.screenshot({ path: join(SHOTS_DIR, "classic-gap-hasOlder-false.png") });

    const summary = await tl.evaluate((el) => ({
      text: el.innerText,
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      gapBannerCount: el.querySelectorAll('[data-testid="tl-gap-banner"]').length,
      gapBannerText: el.querySelector('[data-testid="tl-gap-banner"]')?.textContent ?? "",
      backstageToggles: Array.from(el.querySelectorAll(".tl-backstage-toggle")).map((b) => b.textContent),
      rowOrder: Array.from(el.querySelectorAll(".tl")).map((n) => n.getAttribute("data-testid") || n.className).slice(0, 40),
    }));
    console.log("SUMMARY after hasOlder:false gap refresh:", JSON.stringify({ ...summary, text: summary.text.slice(0, 600) }, null, 2));

    // Must open/stay at current tail (bottom).
    assert.ok(summary.scrollHeight - summary.scrollTop - summary.clientHeight < 80, "must stay at current tail");
    // Must show explicit gap banner — NEVER silently join early rows to tail across missing seqs!
    assert.equal(summary.gapBannerCount, 1, "gap banner must stay visible even when current response says hasOlder: false");
    assert.match(summary.gapBannerText, /Gap in chat \(\d+ missed events\)/);

    // Click Load missed messages while server still returns empty [] / hasOlder: false.
    await chatCol.getByTestId("tl-gap-fill-btn").click();
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="tl-gap-banner"]').length === 1 &&
        Boolean(document.querySelector(".tl-gap-err")?.textContent?.trim()),
      null,
      { timeout: 5000 },
    );
    assert.ok(beforeCalls >= 1, "Retry must query the server");
    assert.equal(await chatCol.getByTestId("tl-gap-banner").count(), 1, "empty before reply must NOT clear gap banner");

    // Once server history actually recovers, Retry bridges cleanly in exact order with no duplicates.
    // The 30-turn gap spans >60 projected entries, so keep clicking until the banner clears.
    phase = "bridged";
    const fillBtn = chatCol.getByTestId("tl-gap-fill-btn");
    for (let i = 0; i < 4 && (await chatCol.getByTestId("tl-gap-banner").count()) > 0; i++) {
      await fillBtn.click();
      await page.waitForTimeout(250);
    }
    await chatCol.getByText(GAP_BRIDGE_OWNER).waitFor({ state: "attached", timeout: 10_000 });
    assert.equal(await chatCol.getByTestId("tl-gap-banner").count(), 0, "gap banner clears only after real bridge");

    const texts = await tl.evaluate((el) => el.innerText);
    const iOld = texts.indexOf(OLD_OWNER_1001);
    const iBridge = texts.indexOf(GAP_BRIDGE_OWNER);
    const i553 = texts.indexOf(CUR_MSG_553);
    const i556 = texts.indexOf(CUR_MSG_556);
    const i627 = texts.indexOf(CUR_MSG_627);
    assert.ok(iOld >= 0 && iBridge > iOld && i553 > iBridge && i556 > i553 && i627 > i556,
      `expected chronological order, got ${JSON.stringify({ iOld, iBridge, i553, i556, i627 })}`);
    assert.equal(texts.split(OLD_OWNER_1001).length - 1, 1, "no duplicate old owner message");
    assert.equal(texts.split(GAP_BRIDGE_OWNER).length - 1, 1, "no duplicate bridge message");
    assert.equal(texts.split(CUR_MSG_627).length - 1, 1, "no duplicate tail message");
  });
});

test("Classic desktop ~830x1290: bridge returning non-overlapping partial page with hasOlder:false keeps gap banner", { skip, timeout: 120_000 }, async (t) => {
  const predEntries = toTimeline(buildPredEvents());
  const { all, early, tail } = buildLead2EarlyAndTailEvents({ gapTurns: 30 });
  const partialMid = all.filter((e) => (e.seqStart ?? 0) >= tail[0].seqStart - 15 && (e.seqStart ?? 0) < tail[0].seqStart);
  assert.ok(partialMid.length > 0 && partialMid[0].seqStart > early.at(-1).seqEnd + 1, "partial page must still leave a real gap");

  let phase = "early";
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const active = [LEAD_2];
    const archived = [LEAD_1];
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 830, height: 1290 }, colorScheme: "dark" },
      defaultTimeout: 12_000,
      initScript: classicInit(active),
      routeHandlers: baseRoutes({
        activeAgentsRef: () => active,
        archivedAgentsRef: () => archived,
        timelineHandler: (route, id, url) => {
          const direction = url.searchParams.get("direction") || "tail";
          const cursorSeq = parseCursorSeq(url);
          const limit = Number(url.searchParams.get("limit") || 60);
          if (id === LEAD_1.id) {
            return route.fulfill({ json: pageEntries(predEntries, { direction, cursorSeq, limit }) });
          }
          if (direction === "before") {
            return route.fulfill({
              json: {
                entries: partialMid,
                hasOlder: false,
                lastSeq: tail.at(-1).seqEnd,
                startCursor: { epoch: "runner", seq: partialMid[0].seqStart },
              },
            });
          }
          if (phase === "early") {
            return route.fulfill({
              json: {
                entries: early,
                hasOlder: false,
                lastSeq: early.at(-1).seqEnd,
                startCursor: { epoch: "runner", seq: early[0].seqStart },
              },
            });
          }
          return route.fulfill({
            json: {
              entries: tail,
              hasOlder: true,
              lastSeq: tail.at(-1).seqEnd,
              startCursor: { epoch: "runner", seq: tail[0].seqStart },
            },
          });
        },
      }),
    });

    const { chatCol, tl } = await openClassicOverlord(page, baseUrl);
    await chatCol.getByText(OLD_OWNER_1001).waitFor({ state: "visible", timeout: 10_000 });

    phase = "tail_gap_has_older";
    await page.evaluate((updated) => {
      window.__emitRunner({ kind: "roster", agents: [updated] });
    }, { ...LEAD_2, status: "running" });

    await chatCol.getByText(CUR_MSG_627).waitFor({ state: "attached", timeout: 10_000 });
    await page.waitForTimeout(250);

    const gapCount = await tl.locator('[data-testid="tl-gap-banner"]').count();
    assert.equal(gapCount, 1, "partial non-overlapping before reply with hasOlder:false must NOT silently clear gap banner");

    // Manual Retry receiving the same non-overlapping partial hasOlder:false page must also keep the gap banner and show error.
    await chatCol.getByTestId("tl-gap-fill-btn").click();
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="tl-gap-banner"]').length === 1 &&
        Boolean(document.querySelector(".tl-gap-err")?.textContent?.trim()),
      null,
      { timeout: 5000 },
    );
    assert.equal(await tl.locator('[data-testid="tl-gap-banner"]').count(), 1, "fillGap partial non-overlapping hasOlder:false must keep gap banner");
  });
});

test("Classic desktop ~830x1290: non-timeline seq gap with hasOlder:false probes once and bridges cleanly without false gap banner", { skip, timeout: 120_000 }, async (t) => {
  const predEntries = toTimeline(buildPredEvents());
  const events = [];
  const push = (ev, ts) => events.push({ ...ev, seq: events.length, ts });
  push({ type: "input", text: "You are ★ HUB ord2, the successor lead for lane `vibesquad` (handoff trigger=cap from rn-lead-1)." }, PICKUP_MS);
  push({ type: "turn_done" }, PICKUP_MS + 1000);
  push({ type: "input", owner: true, text: CUR_MSG_556 }, CUR_556_MS);
  push({ type: "turn_done" }, CUR_556_MS + 1000);
  const earlyEndSeq = events.length - 1;
  // Non-timeline events (no timeline row emitted) sitting between early and tail.
  for (let i = 0; i < 4; i++) {
    push({ type: "status", status: "idle" }, CUR_556_MS + 2000 + i * 1000);
  }
  const tailStartSeq = events.length;
  push({ type: "output", text: CUR_MSG_627 }, CUR_627_MS);
  push({ type: "turn_done" }, CUR_627_MS + 1000);

  const all = toTimeline(events);
  const early = all.filter((e) => (e.seqStart ?? 0) <= earlyEndSeq);
  const tail = all.filter((e) => (e.seqStart ?? 0) >= tailStartSeq);
  assert.ok(tail[0].seqStart > early.at(-1).seqEnd + 1, "non-timeline events must skip seq numbers");

  let phase = "early";
  let beforeCalls = 0;
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const active = [LEAD_2];
    const archived = [LEAD_1];
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 830, height: 1290 }, colorScheme: "dark" },
      defaultTimeout: 12_000,
      initScript: classicInit(active),
      routeHandlers: baseRoutes({
        activeAgentsRef: () => active,
        archivedAgentsRef: () => archived,
        timelineHandler: (route, id, url) => {
          const direction = url.searchParams.get("direction") || "tail";
          const cursorSeq = parseCursorSeq(url);
          const limit = Number(url.searchParams.get("limit") || 60);
          if (id === LEAD_1.id) {
            return route.fulfill({ json: pageEntries(predEntries, { direction, cursorSeq, limit }) });
          }
          if (direction === "before") {
            beforeCalls++;
            return route.fulfill({ json: pageEntries(all, { direction, cursorSeq, limit }) });
          }
          const slice = phase === "early" ? early : tail;
          return route.fulfill({
            json: {
              entries: slice,
              hasOlder: false,
              lastSeq: slice.at(-1).seqEnd,
              startCursor: { epoch: "runner", seq: slice[0].seqStart },
            },
          });
        },
      }),
    });

    const { chatCol, tl } = await openClassicOverlord(page, baseUrl);
    await chatCol.getByText(OLD_OWNER_1001).waitFor({ state: "visible", timeout: 10_000 });

    phase = "tail";
    await page.evaluate((updated) => {
      window.__emitRunner({ kind: "roster", agents: [updated] });
    }, { ...LEAD_2, status: "running" });

    await chatCol.getByText(CUR_MSG_627).waitFor({ state: "attached", timeout: 10_000 });
    await page.waitForTimeout(200);
    assert.ok(beforeCalls >= 1, "must probe before once even when tail says hasOlder:false");
    assert.equal(await tl.locator('[data-testid="tl-gap-banner"]').count(), 0, "non-timeline gap must close cleanly without false gap banner");
    assert.equal(await tl.getByText(OLD_OWNER_1001).count(), 1, "older history stays reachable above");
    assert.equal(await tl.getByText(CUR_MSG_627).count(), 1, "latest message visible");
  });
});

test("Classic desktop ~830x1290: strictly contiguous tail refresh (nextFirstSeq === prevMax + 1) joins cleanly with no false gap banner", { skip, timeout: 120_000 }, async (t) => {
  const predEntries = toTimeline(buildPredEvents());
  const { all } = buildLead2EarlyAndTailEvents({ gapTurns: 0 });
  const splitIdx = all.length - 6;
  const firstHalf = all.slice(0, splitIdx);
  const secondHalf = all.slice(splitIdx);
  assert.equal(secondHalf[0].seqStart, firstHalf.at(-1).seqEnd + 1, "secondHalf must start strictly at prevMax + 1");

  let phase = "first";
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const active = [LEAD_2];
    const archived = [LEAD_1];
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 830, height: 1290 }, colorScheme: "dark" },
      defaultTimeout: 12_000,
      initScript: classicInit(active),
      routeHandlers: baseRoutes({
        activeAgentsRef: () => active,
        archivedAgentsRef: () => archived,
        timelineHandler: (route, id, url) => {
          const direction = url.searchParams.get("direction") || "tail";
          const cursorSeq = parseCursorSeq(url);
          const limit = Number(url.searchParams.get("limit") || 60);
          if (id === LEAD_1.id) {
            return route.fulfill({ json: pageEntries(predEntries, { direction, cursorSeq, limit }) });
          }
          if (direction === "before") {
            return route.fulfill({ json: pageEntries(all, { direction, cursorSeq, limit }) });
          }
          const slice = phase === "first" ? firstHalf : secondHalf;
          return route.fulfill({
            json: {
              entries: slice,
              hasOlder: false,
              lastSeq: slice.at(-1).seqEnd,
              startCursor: { epoch: "runner", seq: slice[0].seqStart },
            },
          });
        },
      }),
    });

    const { chatCol, tl } = await openClassicOverlord(page, baseUrl);
    await chatCol.getByText(OLD_OWNER_1001).waitFor({ state: "visible", timeout: 10_000 });

    phase = "second";
    await page.evaluate((updated) => {
      window.__emitRunner({ kind: "roster", agents: [updated] });
    }, { ...LEAD_2, status: "running" });

    await chatCol.getByText(CUR_MSG_627).waitFor({ state: "attached", timeout: 10_000 });
    await page.waitForTimeout(200);
    assert.equal(await tl.locator('[data-testid="tl-gap-banner"]').count(), 0, "strictly contiguous tail refresh must not show a false gap banner");
    assert.equal(await tl.getByText(OLD_OWNER_1001).count(), 1, "older history remains reachable above");
    assert.equal(await tl.getByText(CUR_MSG_627).count(), 1, "latest message visible");
  });
});

test("Classic desktop ~830x1290: cold mount of long session opens at tail, keeps predecessor unspliced until Load older reaches start, survives reconnect & status refresh", { skip, timeout: 120_000 }, async (t) => {
  const predEntries = toTimeline(buildPredEvents());
  const { all } = buildLead2EarlyAndTailEvents({ gapTurns: 30 });
  assert.ok(all.length > 100, `expected >100 entries, got ${all.length}`);

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const active = [LEAD_2];
    const archived = [LEAD_1];
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 830, height: 1290 }, colorScheme: "dark" },
      defaultTimeout: 12_000,
      initScript: classicInit(active),
      routeHandlers: baseRoutes({
        activeAgentsRef: () => active,
        archivedAgentsRef: () => archived,
        timelineHandler: (route, id, url) => {
          const direction = url.searchParams.get("direction") || "tail";
          const cursorSeq = parseCursorSeq(url);
          const limit = Number(url.searchParams.get("limit") || 60);
          const src = id === LEAD_1.id ? predEntries : all;
          return route.fulfill({ json: pageEntries(src, { direction, cursorSeq, limit }) });
        },
      }),
    });

    const { chatCol, tl } = await openClassicOverlord(page, baseUrl);
    await chatCol.getByText(CUR_MSG_627).waitFor({ state: "visible", timeout: 10_000 });

    // Must open at current tail and NOT splice predecessor before reaching start.
    const initMetrics = await tl.evaluate((el) => ({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      hasOld: el.innerText.includes("OLD_1001_OWNER"),
      hasPickup: Boolean(el.querySelector('[data-testid="tl-handoff-pickup"]')),
      hasLoadOlder: Boolean(el.querySelector('[data-testid="tl-load-older-btn"]')),
      hasGapBanner: Boolean(el.querySelector('[data-testid="tl-gap-banner"]')),
    }));
    assert.ok(initMetrics.scrollHeight - initMetrics.scrollTop - initMetrics.clientHeight < 80, "must open scrolled to current tail");
    assert.equal(initMetrics.hasOld, false, "must NOT splice predecessor into incomplete current tail");
    assert.equal(initMetrics.hasPickup, false, "must NOT show handoff pickup before reaching current start");
    assert.equal(initMetrics.hasLoadOlder, true, "must expose Load older messages");
    assert.equal(initMetrics.hasGapBanner, false, "no spurious gap banner on normal long session");

    // Trigger status refresh + reconnect.
    await page.evaluate((updated) => {
      window.__emitRunner({ kind: "roster", agents: [updated] });
      window.__emitRunner({ kind: "connected" });
    }, { ...LEAD_2, status: "running" });
    await page.waitForTimeout(250);
    assert.equal(await chatCol.getByText(OLD_OWNER_1001).count(), 0, "status refresh + reconnect must NOT splice predecessor early");

    // Page back until predecessor legitimately splices in order.
    const loadOlder = chatCol.getByTestId("tl-load-older-btn");
    for (let i = 0; i < 6 && (await loadOlder.count()) > 0; i++) {
      await loadOlder.click();
      await page.waitForTimeout(200);
    }
    await chatCol.getByText(OLD_OWNER_1001).waitFor({ state: "attached", timeout: 10_000 });
    await chatCol.getByTestId("tl-handoff-pickup").waitFor({ state: "attached", timeout: 10_000 });
    const fullText = await tl.evaluate((el) => el.innerText);
    const iOld = fullText.indexOf(OLD_OWNER_1001);
    const iBridge = fullText.indexOf(GAP_BRIDGE_OWNER);
    const i553 = fullText.indexOf(CUR_MSG_553);
    const i556 = fullText.indexOf(CUR_MSG_556);
    const i627 = fullText.indexOf(CUR_MSG_627);
    assert.ok(iOld >= 0 && iBridge > iOld && i553 > iBridge && i556 > i553 && i627 > i556,
      `expected strict chronological order across predecessor and pages, got ${JSON.stringify({ iOld, iBridge, i553, i556, i627 })}`);
  });
});
