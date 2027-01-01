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

// Build exact metadata shape: 303 projected rows strictly before 5:53 PM ET + 60 projected rows from
// 5:53 PM ET through 6:27 PM ET = 363 total rows (within last 500, tail(60) starts right at 5:53 PM ET
// with hasOlder: true).
function buildMetadataShape303() {
  const events = [];
  const push = (ev, ts) => events.push({ ...ev, seq: events.length, ts });
  let clock = PICKUP_MS;
  const tick = (ms = 5_000) => (clock += ms);

  // 1) Boot prompt (becomes handoff pickup row #1 of the 303 earlier rows).
  push(
    {
      type: "input",
      text: "You are ★ HUB ord2, the successor lead for lane `vibesquad` (handoff trigger=cap from rn-lead-1).",
    },
    clock,
  );
  push({ type: "turn_done" }, tick(2_000));

  // 2) 151 input+output pairs (= 302 rows), total 1 + 302 = 303 earlier rows before 5:53 PM ET.
  for (let i = 1; i <= 151; i++) {
    const label = String(i).padStart(3, "0");
    push({ type: "input", senderId: `rn-e-${label}`, text: `EARLY_IN_${label}: overnight check-in ${label}` }, tick(30_000));
    push({ type: "output", text: `EARLY_OUT_${label}: ack ${label}.` }, tick(2_000));
    push({ type: "turn_done" }, tick(1_000));
  }

  // 3) 60 rows from 5:53 PM ET through 6:27 PM ET so tail(limit=60) starts exactly at CUR_MSG_553.
  push({ type: "output", text: CUR_MSG_553 }, CUR_553_MS);
  push({ type: "turn_done" }, CUR_553_MS + 1_000);
  push({ type: "input", owner: true, text: CUR_MSG_556 }, CUR_556_MS);
  push({ type: "turn_done" }, CUR_556_MS + 1_000);
  // 28 agent update pairs (56 rows) -> 1 + 1 + 56 = 58 rows so far.
  for (let i = 1; i <= 28; i++) {
    const label = String(i).padStart(2, "0");
    push({ type: "input", senderId: `rn-late-${label}`, text: `LATE_UPD_${label}: update ${label}` }, CUR_556_MS + i * 20_000);
    push({ type: "output", text: `LATE_ACK_${label}: ack ${label}.` }, CUR_556_MS + i * 20_000 + 2_000);
    push({ type: "turn_done" }, CUR_556_MS + i * 20_000 + 3_000);
  }
  // 1 extra owner nudge + 6:27 PM reply = 60 rows total.
  push({ type: "input", owner: true, text: "CUR_625_OWNER: final check before 6:27 PM ET." }, CUR_627_MS - 120_000);
  push({ type: "turn_done" }, CUR_627_MS - 119_000);
  push({ type: "output", text: CUR_MSG_627 }, CUR_627_MS);
  push({ type: "turn_done" }, CUR_627_MS + 1_000);

  const all = toTimeline(events);
  const idx553 = all.findIndex((e) => typeof e.item?.text === "string" && e.item.text.includes(CUR_MSG_553));
  assert.equal(idx553, 303, `expected exactly 303 earlier rows before 5:53 PM ET, got ${idx553}`);
  const tail60 = all.slice(idx553);
  assert.equal(tail60.length, 60, `expected exactly 60 rows from 5:53 PM ET through 6:27 PM ET, got ${tail60.length}`);
  assert.ok(all.length <= 500, `expected total rows within last 500, got ${all.length}`);
  const earlyOnly = all.slice(0, idx553);
  return { all, earlyOnly, tail60, idx553 };
}

function assert303ChronologicalOrderAndNoDupes(fullText) {
  const markers = [
    OLD_OWNER_1001,
    "EARLY_OUT_001: ack 001.",
    "EARLY_OUT_030: ack 030.",
    "EARLY_OUT_060: ack 060.",
    "EARLY_OUT_090: ack 090.",
    "EARLY_OUT_120: ack 120.",
    "EARLY_OUT_151: ack 151.",
    CUR_MSG_553,
    CUR_MSG_556,
    CUR_MSG_627,
  ];
  let prevIdx = -1;
  for (const m of markers) {
    const count = fullText.split(m).length - 1;
    assert.equal(count, 1, `expected marker "${m}" exactly once, got ${count}`);
    const idx = fullText.indexOf(m);
    assert.ok(idx > prevIdx, `marker "${m}" out of chronological order (idx=${idx}, prevIdx=${prevIdx})`);
    prevIdx = idx;
  }
}

async function pageBackAllOlder(chatCol, tl, expectedBeforeMin = 6) {
  const loadOlder = chatCol.getByTestId("tl-load-older-btn");
  let clicks = 0;
  for (; clicks < 10 && (await loadOlder.count()) > 0; clicks++) {
    await loadOlder.click();
    await chatCol.page().waitForTimeout(200);
  }
  assert.ok(clicks >= expectedBeforeMin, `expected at least ${expectedBeforeMin} Load older clicks for 303 rows at limit 60, got ${clicks}`);
  // Wait for Load older button to disappear and predecessor to attach.
  await chatCol.getByText(OLD_OWNER_1001).waitFor({ state: "attached", timeout: 10_000 });
  assert.equal(await tl.locator('[data-testid="tl-load-older-btn"]').count(), 0, "Load older must disappear once start is reached");
  return clicks;
}

test("Classic desktop ~830x1290: 303 earlier rows before 5:53 PM ET (hasOlder:true) cold mount pages cleanly to predecessor with zero dupes or false gap", { skip, timeout: 120_000 }, async (t) => {
  const predEntries = toTimeline(buildPredEvents());
  const { all } = buildMetadataShape303();
  const beforeSeqs = [];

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
          if (id === LEAD_2.id && direction === "before") beforeSeqs.push(cursorSeq);
          const src = id === LEAD_1.id ? predEntries : all;
          return route.fulfill({ json: pageEntries(src, { direction, cursorSeq, limit }) });
        },
      }),
    });

    const { chatCol, tl } = await openClassicOverlord(page, baseUrl);
    await chatCol.getByText(CUR_MSG_627).waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForTimeout(200);

    const init = await tl.evaluate((el) => ({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      text: el.innerText,
      hasGap: Boolean(el.querySelector('[data-testid="tl-gap-banner"]')),
      hasLoadOlder: Boolean(el.querySelector('[data-testid="tl-load-older-btn"]')),
      hasPickup: Boolean(el.querySelector('[data-testid="tl-handoff-pickup"]')),
    }));
    assert.ok(init.scrollHeight - init.scrollTop - init.clientHeight < 80, "must open at current tail (6:27 PM ET)");
    assert.equal(init.hasGap, false, "no gap banner on valid partial tail");
    assert.equal(init.hasLoadOlder, true, "Load older must be available for 303 earlier rows");
    assert.equal(init.hasPickup, false, "must NOT show handoff pickup above 5:53 PM ET");
    assert.equal(init.text.includes(OLD_OWNER_1001), false, "must NOT splice predecessor above 5:53 PM ET");
    assert.ok(init.text.includes(CUR_MSG_553), "5:53 PM ET row should be present at top of tail(60)");

    // Expand all backstage runs if needed only after paging back.
    const clicks = await pageBackAllOlder(chatCol, tl, 6);
    assert.equal(beforeSeqs.length, 6, `expected 6 before fetches (303 rows @ limit 60), got ${beforeSeqs.length} (${clicks} clicks)`);
    assert.equal(await tl.locator('[data-testid="tl-gap-banner"]').count(), 0, "no false gap banner while paging back");
    await chatCol.getByTestId("tl-handoff-pickup").waitFor({ state: "attached", timeout: 10_000 });

    // Expand collapsed backstage update groups so all EARLY_OUT_* markers are measurable in innerText.
    const toggles = tl.locator(".tl-backstage-toggle");
    const toggleCount = await toggles.count();
    for (let i = 0; i < toggleCount; i++) {
      const txt = await toggles.nth(i).textContent();
      if (txt && txt.includes("Show")) await toggles.nth(i).click();
    }
    const fullText = await tl.evaluate((el) => el.innerText);
    assert303ChronologicalOrderAndNoDupes(fullText);
  });
});

test("Classic desktop ~830x1290: same-agent saved predSegments followed by partial tail refresh (303 earlier rows, hasOlder:true) does NOT splice predecessor above 5:53 PM ET and pages cleanly", { skip, timeout: 120_000 }, async (t) => {
  const predEntries = toTimeline(buildPredEvents());
  const { all } = buildMetadataShape303();
  let phase = "empty"; // empty hasOlder:false populates predSegments -> partial_303 hasOlder:true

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
          if (direction === "tail" && phase === "empty") {
            return route.fulfill({ json: { entries: [], hasOlder: false, lastSeq: -1, startCursor: null } });
          }
          return route.fulfill({ json: pageEntries(all, { direction, cursorSeq, limit }) });
        },
      }),
    });

    const { chatCol, tl } = await openClassicOverlord(page, baseUrl);
    // Saved predSegments now populated on LEAD_2 from initial empty hasOlder:false load.
    await chatCol.getByText(OLD_OWNER_1001).waitFor({ state: "visible", timeout: 10_000 });

    // Status refresh delivers partial current tail (303 earlier rows before 5:53 PM ET, hasOlder: true).
    phase = "partial_303";
    await page.evaluate((updated) => {
      window.__emitRunner({ kind: "roster", agents: [updated] });
    }, { ...LEAD_2, status: "running" });

    await chatCol.getByText(CUR_MSG_627).waitFor({ state: "attached", timeout: 10_000 });
    await page.waitForTimeout(250);

    const afterRefresh = await tl.evaluate((el) => ({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      text: el.innerText,
      hasGap: Boolean(el.querySelector('[data-testid="tl-gap-banner"]')),
      hasPickup: Boolean(el.querySelector('[data-testid="tl-handoff-pickup"]')),
      hasLoadOlder: Boolean(el.querySelector('[data-testid="tl-load-older-btn"]')),
    }));
    assert.ok(afterRefresh.scrollHeight - afterRefresh.scrollTop - afterRefresh.clientHeight < 80, "must stay at tail after partial refresh");
    assert.equal(afterRefresh.text.includes(OLD_OWNER_1001), false, "saved predSegments MUST NOT splice above partial tail (5:53 PM ET)");
    assert.equal(afterRefresh.hasPickup, false, "handoff pickup MUST NOT show above partial tail (5:53 PM ET)");
    assert.equal(afterRefresh.hasGap, false, "no false gap banner on empty->partial tail replace");
    assert.equal(afterRefresh.hasLoadOlder, true, "Load older must remain available");

    // Page back through all 303 earlier rows; saved predecessor reappears only once start is reached.
    await pageBackAllOlder(chatCol, tl, 6);
    await chatCol.getByTestId("tl-handoff-pickup").waitFor({ state: "attached", timeout: 10_000 });
    assert.equal(await tl.locator('[data-testid="tl-gap-banner"]').count(), 0, "no false gap banner after paging back");

    const toggles = tl.locator(".tl-backstage-toggle");
    const toggleCount = await toggles.count();
    for (let i = 0; i < toggleCount; i++) {
      const txt = await toggles.nth(i).textContent();
      if (txt && txt.includes("Show")) await toggles.nth(i).click();
    }
    const fullText = await tl.evaluate((el) => el.innerText);
    assert303ChronologicalOrderAndNoDupes(fullText);
  });
});

test("Classic desktop ~830x1290: saved predSegments + loaded early rows jumping past 301 intervening rows (>300 bridge cap) keeps gap banner and never splices predecessor above 5:53 PM ET", { skip, timeout: 120_000 }, async (t) => {
  const predEntries = toTimeline(buildPredEvents());
  const { all, earlyOnly, tail60 } = buildMetadataShape303();
  const earlySlice = earlyOnly.slice(0, 2); // pickup + EARLY_IN_001; leaves 301 intervening rows (> 5 * 60 cap)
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
          if (phase === "early") {
            return route.fulfill({
              json: {
                entries: earlySlice,
                hasOlder: false,
                lastSeq: earlySlice.at(-1).seqEnd,
                startCursor: { epoch: "runner", seq: earlySlice[0].seqStart },
              },
            });
          }
          return route.fulfill({
            json: {
              entries: tail60,
              hasOlder: true,
              lastSeq: tail60.at(-1).seqEnd,
              startCursor: { epoch: "runner", seq: tail60[0].seqStart },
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
    await page.waitForTimeout(300);

    // 301 intervening rows exceed MAX_GAP_FILL_PAGES * 60 (300): gap banner MUST stay visible above post-gap tail.
    assert.equal(beforeCalls, 5, `expected 5 bounded bridge fetches before stopping at cap, got ${beforeCalls}`);
    assert.equal(await tl.locator('[data-testid="tl-gap-banner"]').count(), 1, "301 intervening rows (>300 cap) must keep explicit gap banner");
    const gappedText = await tl.evaluate((el) => el.innerText);
    const iOldGap = gappedText.indexOf(OLD_OWNER_1001);
    const iBannerGap = gappedText.indexOf("Gap in chat");
    const i553Gap = gappedText.indexOf(CUR_MSG_553);
    assert.ok(iOldGap >= 0 && iBannerGap > iOldGap && i553Gap > iBannerGap,
      `gap banner must sit between old predecessor/early rows and 5:53 PM ET tail: ${JSON.stringify({ iOldGap, iBannerGap, i553Gap })}`);

    // Clicking Load missed messages fetches the remaining intervening rows and closes the gap cleanly.
    await chatCol.getByTestId("tl-gap-fill-btn").click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="tl-gap-banner"]').length === 0, null, { timeout: 5000 });
    const toggles = tl.locator(".tl-backstage-toggle");
    const toggleCount = await toggles.count();
    for (let i = 0; i < toggleCount; i++) {
      const txt = await toggles.nth(i).textContent();
      if (txt && txt.includes("Show")) await toggles.nth(i).click();
    }
    const fullText = await tl.evaluate((el) => el.innerText);
    assert303ChronologicalOrderAndNoDupes(fullText);
  });
});

test("ShellV2 live handoff (handoffMountKey): preserved predSegments onto 303-earlier-row partial tail (hasOlder:true) does NOT splice predecessor above 5:53 PM ET and pages cleanly", { skip, timeout: 120_000 }, async (t) => {
  const predEntries = toTimeline(buildPredEvents());
  const { all } = buildMetadataShape303();
  const liveLead1 = { ...LEAD_1, status: "idle", archivedAt: undefined, labels: { ...LEAD_1.labels, role: "lead" } };
  const beforeSeqs = [];

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let activeAgents = [liveLead1];
    let archivedAgents = [];
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1280, height: 900 }, colorScheme: "dark" },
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
        ["**/api/teams*", (route) => route.fulfill({ json: { revision: "4952-v2-303", teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const url = new URL(route.request().url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            const direction = url.searchParams.get("direction") || "tail";
            const limit = Number(url.searchParams.get("limit") || 60);
            const cursorSeq = parseCursorSeq(url);
            if (id === LEAD_2.id && direction === "before") beforeSeqs.push(cursorSeq);
            const src = id === LEAD_1.id ? predEntries : id === LEAD_2.id ? all : [];
            return route.fulfill({ json: pageEntries(src, { direction, cursorSeq, limit }) });
          }
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) {
            const id = decodeURIComponent(agMatch[1]);
            const ag = id === LEAD_1.id ? (archivedAgents[0] ?? liveLead1) : id === LEAD_2.id ? LEAD_2 : null;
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
    const tl = chat.locator(".timeline");
    await chat.getByText(OLD_OWNER_1001).waitFor({ state: "visible", timeout: 10_000 });

    // Live handoff onto LEAD_2 (same handoffMountKey): predSegments carried from LEAD_1, while LEAD_2 tail has 303 earlier rows.
    activeAgents = [LEAD_2];
    archivedAgents = [LEAD_1];
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), [LEAD_2]);
    await chat.getByText(CUR_MSG_627).waitFor({ state: "attached", timeout: 10_000 });
    await page.waitForTimeout(250);

    const afterHandoff = await tl.evaluate((el) => ({
      text: el.innerText,
      hasGap: Boolean(el.querySelector('[data-testid="tl-gap-banner"]')),
      hasLoadOlder: Boolean(el.querySelector('[data-testid="tl-load-older-btn"]')),
      hasPickup: Boolean(el.querySelector('[data-testid="tl-handoff-pickup"]')),
    }));
    assert.equal(afterHandoff.text.includes(OLD_OWNER_1001), false, "live 168bd0b44 regression: preserved predSegments MUST NOT splice above 5:53 PM ET");
    assert.equal(afterHandoff.hasPickup, false, "handoff pickup MUST NOT appear above incomplete tail");
    assert.equal(afterHandoff.hasGap, false, "no false gap banner on live handoff to partial tail");
    assert.equal(afterHandoff.hasLoadOlder, true, "Load older must remain available");

    const clicks = await pageBackAllOlder(chat, tl, 6);
    assert.equal(beforeSeqs.length, 6, `expected 6 before fetches (303 rows @ limit 60), got ${beforeSeqs.length} (${clicks} clicks)`);
    assert.equal(await tl.locator('[data-testid="tl-gap-banner"]').count(), 0, "no false gap banner while paging back");
    await chat.getByTestId("tl-handoff-pickup").waitFor({ state: "attached", timeout: 10_000 });

    const toggles = tl.locator(".tl-backstage-toggle");
    const toggleCount = await toggles.count();
    for (let i = 0; i < toggleCount; i++) {
      const txt = await toggles.nth(i).textContent();
      if (txt && txt.includes("Show")) await toggles.nth(i).click();
    }
    const fullText = await tl.evaluate((el) => el.innerText);
    assert303ChronologicalOrderAndNoDupes(fullText);
  });
});
