import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  browserSkipReason,
  findBrowser,
  resolvePlaywright,
  serveDist,
  withBrowserSession,
} from "../scripts/ui-overlap/env.mjs";
import {
  chatFyiEndpointUrl,
  clipChatFyiToTimelineWindow,
  fetchChatFyiEntries,
  isExplicitChatFyi,
  resolveChatFyiScope,
  selectChatFyiEntries,
} from "../src/oneChatFyi.ts";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const SHOTS = process.env.CHAT_FYI_SHOTS || "";

const NOW = Date.now();
const isoAgo = (mins) => new Date(NOW - mins * 60_000).toISOString();
const NY_ID_1 = "ny-0123456789abcdef0123";
const NY_ID_2 = "ny-fedcba9876543210fedc";

// ─── Pure unit tests ──────────────────────────────────────────────────────────

test("isExplicitChatFyi allows only decision records with strict chatFyi === true", () => {
  const valid = {
    ts: isoAgo(5),
    team: "vibesquad",
    lane: "desk",
    agent: "Desk Lead",
    type: "decision",
    chatFyi: true,
    text: "FYI — going ahead on lean: Use 6px radius — Keep compact cards?",
  };
  assert.equal(isExplicitChatFyi(valid), true);

  // Reject missing / non-boolean chatFyi, wrong types, fake text, bad timestamp, empty text.
  assert.equal(isExplicitChatFyi({ ...valid, chatFyi: undefined }), false);
  assert.equal(isExplicitChatFyi({ ...valid, chatFyi: false }), false);
  assert.equal(isExplicitChatFyi({ ...valid, chatFyi: "true" }), false);
  assert.equal(isExplicitChatFyi({ ...valid, type: "needs-you" }), false);
  assert.equal(isExplicitChatFyi({ ...valid, type: "handoff" }), false);
  assert.equal(isExplicitChatFyi({ ...valid, type: "restart" }), false);
  assert.equal(isExplicitChatFyi({ ...valid, type: "failover" }), false);
  assert.equal(isExplicitChatFyi({ ...valid, type: "routing" }), false);
  assert.equal(isExplicitChatFyi({ ...valid, type: "status_checkin" }), false);
  assert.equal(isExplicitChatFyi({ ...valid, type: "metric" }), false);
  assert.equal(isExplicitChatFyi({ ...valid, type: "done" }), false);
  assert.equal(isExplicitChatFyi({ ...valid, type: "blocker" }), false);
  assert.equal(isExplicitChatFyi({ ...valid, type: "you" }), false);
  assert.equal(isExplicitChatFyi({ ...valid, text: "   " }), false);
  assert.equal(isExplicitChatFyi({ ...valid, ts: "not-a-date" }), false);
  assert.equal(isExplicitChatFyi(null), false);
});

test("resolveChatFyiScope matches hub lead Squad-wide, Buddy/lane lead lane-only, and hides workers", () => {
  const hubPin = {
    squad: { id: "vibesquad" },
    lane: { id: "hub" },
    lead: { agent: { id: "overlord-1" } },
    brainstorm: { agent: { id: "riff-1" } },
  };
  const deskPin = {
    squad: { id: "vibesquad" },
    lane: { id: "desk" },
    lead: { agent: { id: "desk-lead" } },
    brainstorm: { agent: { id: "desk-buddy" } },
  };

  assert.deepEqual(
    resolveChatFyiScope({ compactOverlordChat: true, agentId: "overlord-1", pin: hubPin, isHub: true }),
    { teamId: "vibesquad", laneId: "hub", isHubLead: true },
  );
  // Hub Buddy (RiffBot) stays lane-scoped (mirrors D2 squadWide rule).
  assert.deepEqual(
    resolveChatFyiScope({ compactOverlordChat: true, agentId: "riff-1", pin: hubPin, isHub: true }),
    { teamId: "vibesquad", laneId: "hub", isHubLead: false },
  );
  // Feature lane lead and Buddy stay lane-scoped.
  assert.deepEqual(
    resolveChatFyiScope({ compactOverlordChat: true, agentId: "desk-lead", pin: deskPin, isHub: false }),
    { teamId: "vibesquad", laneId: "desk", isHubLead: false },
  );
  assert.deepEqual(
    resolveChatFyiScope({ compactOverlordChat: true, agentId: "desk-buddy", pin: deskPin, isHub: false }),
    { teamId: "vibesquad", laneId: "desk", isHubLead: false },
  );
  // Workers and non-One-Chat timelines never subscribe.
  assert.equal(resolveChatFyiScope({ compactOverlordChat: true, agentId: "worker-1", pin: deskPin, isHub: false }), null);
  assert.equal(resolveChatFyiScope({ compactOverlordChat: false, agentId: "overlord-1", pin: hubPin, isHub: true }), null);
  assert.equal(resolveChatFyiScope({ compactOverlordChat: true, agentId: "overlord-1", pin: null, isHub: true }), null);
});

test("chatFyiEndpointUrl uses existing /__vibesquad/log route with excludeMetrics=1 and lane scoping", () => {
  assert.equal(
    chatFyiEndpointUrl({ teamId: "vibesquad", laneId: "hub", isHubLead: true }),
    "/__vibesquad/log?team=vibesquad&excludeMetrics=1",
  );
  assert.equal(
    chatFyiEndpointUrl({ teamId: "vibesquad", laneId: "desk", isHubLead: false }),
    "/__vibesquad/log?team=vibesquad&excludeMetrics=1&lane=desk",
  );
});

test("selectChatFyiEntries enforces Squad/lane scope, drops backstage chatter, and dedupes cleanly", () => {
  const t10 = isoAgo(10);
  const t09 = isoAgo(9);
  const t08 = isoAgo(8);
  const t08b = new Date(Date.parse(t08) + 2_000).toISOString();
  const t05 = isoAgo(5);
  const entries = [
    // Valid desk FYI
    { ts: t10, team: "vibesquad", lane: "desk", agent: "Desk Lead", type: "decision", chatFyi: true, text: "FYI — going ahead on lean: Compact chips — Tighten spacing?" },
    // Duplicate migrated legacy row (same closes id, slightly different timestamp/text/casing)
    { ts: t09, team: "vibesquad", lane: "art", agent: "vibesquad-server", type: "decision", chatFyi: true, closeReason: "moved to chat", closes: [NY_ID_1], text: "FYI — going ahead on lean: Warm tint — Palette tweak? (moved to chat)" },
    { ts: t08, team: "VibeSquad", lane: "ART", agent: "vibesquad-server", type: "decision", chatFyi: true, closeReason: "moved to chat", closes: [NY_ID_1], text: "FYI — going ahead on lean: Warm tint — Palette tweak? (moved to chat)" },
    // 2s double-write duplicate (same team/lane/agent/text)
    { ts: t08, team: "vibesquad", lane: "desk", agent: "Desk Lead", type: "decision", chatFyi: true, text: "FYI — going ahead on lean: Keep border — Divider line?" },
    { ts: t08b, team: "vibesquad", lane: "desk", agent: "Desk Lead", type: "decision", chatFyi: true, text: "FYI — going ahead on lean: Keep border — Divider line?" },
    // Separate later identical text (>5s apart, no closes id) -> keep both
    { ts: t05, team: "vibesquad", lane: "desk", agent: "Desk Lead", type: "decision", chatFyi: true, text: "FYI — going ahead on lean: Keep border — Divider line?" },
    // Distinct close id -> kept
    { ts: t05, team: "vibesquad", lane: "hub", agent: "vibesquad-server", type: "decision", chatFyi: true, closeReason: "moved to chat", closes: [NY_ID_2], text: "FYI — going ahead on lean: Ship preview — Home card? (moved to chat)" },
    // Cross-Squad leak -> dropped
    { ts: t05, team: "other-squad", lane: "desk", agent: "Other Lead", type: "decision", chatFyi: true, text: "FYI — going ahead on lean: Secret — Other squad?" },
    // Backstage / non-chatFyi chatter -> dropped
    { ts: t05, team: "vibesquad", lane: "desk", agent: "Desk Lead", type: "decision", text: "FYI — going ahead on lean: Not flagged" },
    { ts: t05, team: "vibesquad", lane: "desk", agent: "Desk Lead", type: "handoff", chatFyi: true, text: "handing off to ord2" },
    { ts: t05, team: "vibesquad", lane: "desk", agent: "Desk Lead", type: "restart", chatFyi: true, text: "restarted runner" },
    { ts: t05, team: "vibesquad", lane: "desk", agent: "Desk Lead", type: "failover", chatFyi: true, text: "failover to gemini" },
    { ts: t05, team: "vibesquad", lane: "desk", agent: "Desk Lead", type: "metric", text: "tokens=1234" },
  ];

  // Hub Overlord sees Squad-wide (5 deduped items across desk, art, hub; zero other-squad, zero chatter).
  const squadItems = selectChatFyiEntries(entries, { teamId: "vibesquad", laneId: "hub", isHubLead: true });
  assert.equal(squadItems.length, 5);
  assert.deepEqual(squadItems.map((i) => i.lane), ["desk", "art", "desk", "desk", "hub"]);
  assert.equal(squadItems.filter((i) => i.lane.toLowerCase() === "art").length, 1);
  assert.equal(squadItems.find((i) => i.lane === "art")?.movedFromLegacy, true);
  assert.equal(squadItems.filter((i) => i.text.includes("Keep border")).length, 2);
  assert.equal(squadItems.some((i) => i.text.includes("Other squad")), false);
  assert.equal(squadItems.some((i) => i.text.includes("Not flagged")), false);

  // Lane coordinator sees only its own lane ("desk": 3 items, zero art/hub/other-squad).
  const deskItems = selectChatFyiEntries(entries, { teamId: "vibesquad", laneId: "desk", isHubLead: false });
  assert.equal(deskItems.length, 3);
  assert.ok(deskItems.every((i) => i.lane === "desk"));

  // Missing lane fails closed when not hub lead.
  assert.deepEqual(selectChatFyiEntries(entries, { teamId: "vibesquad", laneId: "", isHubLead: false }), []);

  // Legacy entry without `lane` is dropped for lane-scoped view, kept for hub Squad-wide view.
  const noLane = [{ ts: t05, team: "vibesquad", agent: "Overlord", type: "decision", chatFyi: true, text: "FYI — going ahead on lean: Squad note" }];
  assert.equal(selectChatFyiEntries(noLane, { teamId: "vibesquad", laneId: "desk", isHubLead: false }).length, 0);
  assert.equal(selectChatFyiEntries(noLane, { teamId: "vibesquad", laneId: "hub", isHubLead: true }).length, 1);

  // Cap returns newest items in chronological order.
  const many = Array.from({ length: 25 }, (_, i) => ({
    ts: new Date(NOW - (30 - i) * 60_000).toISOString(),
    team: "vibesquad",
    lane: "desk",
    agent: "Desk Lead",
    type: "decision",
    chatFyi: true,
    text: `FYI — item ${i}`,
  }));
  const capped = selectChatFyiEntries(many, { teamId: "vibesquad", laneId: "desk", isHubLead: false }, { maxItems: 5 });
  assert.deepEqual(capped.map((i) => i.text), ["FYI — item 20", "FYI — item 21", "FYI — item 22", "FYI — item 23", "FYI — item 24"]);
});

test("clipChatFyiToTimelineWindow hides stale FYI entries only when older transcript pages exist", () => {
  const items = [
    { id: "old", tsMs: NOW - 120 * 60_000 },
    { id: "mid", tsMs: NOW - 20 * 60_000 },
    { id: "new", tsMs: NOW - 2 * 60_000 },
  ];
  const rowTimes = [NOW - 30 * 60_000, NOW - 10 * 60_000];
  assert.deepEqual(clipChatFyiToTimelineWindow(items, rowTimes, true).map((x) => x.id), ["mid", "new"]);
  assert.deepEqual(clipChatFyiToTimelineWindow(items, rowTimes, false).map((x) => x.id), ["old", "mid", "new"]);
  assert.deepEqual(clipChatFyiToTimelineWindow(items, [], true).map((x) => x.id), ["old", "mid", "new"]);
});

test("fetchChatFyiEntries skips demo mode and handles failures without throwing", async () => {
  let called = 0;
  const skipped = await fetchChatFyiEntries(
    { teamId: "vibesquad", laneId: "hub", isHubLead: true },
    { demo: true, fetchImpl: async () => { called++; throw new Error("should not call"); } },
  );
  assert.equal(skipped.skipped, true);
  assert.equal(called, 0);

  const failed = await fetchChatFyiEntries(
    { teamId: "vibesquad", laneId: "hub", isHubLead: true },
    { demo: false, fetchImpl: async () => ({ ok: false, status: 500, json: async () => [] }) },
  );
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.items, []);

  const badShape = await fetchChatFyiEntries(
    { teamId: "vibesquad", laneId: "hub", isHubLead: true },
    { demo: false, fetchImpl: async () => ({ ok: true, json: async () => ({ not: "array" }) }) },
  );
  assert.equal(badShape.ok, false);
  assert.deepEqual(badShape.items, []);
});

// ─── Browser verification + 1440/412 screenshots ────────────────────────────────

function makeFyiBrowserFixture({ logEntries, hubFallback = false, laneChat = false }) {
  const teams = [
    {
      id: "vibesquad",
      name: "VibeSquad",
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "desk", name: "Desk Redesign" },
        { id: "art", name: "Art" },
      ],
    },
    ...(hubFallback
      ? [{ id: "otherproj", name: "Other Project", lanes: [{ id: "hub", name: "Hub", hub: true }] }]
      : []),
  ];
  const baseAgent = { provider: "claude", cwd: "/workspace/project" };
  const agents = [
    {
      ...baseAgent,
      id: "rn-overlord",
      title: "Overlord",
      status: "idle",
      createdAt: isoAgo(60),
      updatedAt: isoAgo(1),
      labels: { team: "vibesquad", lane: "hub", role: "lead" },
    },
    ...(laneChat
      ? [{
          ...baseAgent,
          id: "rn-desk-lead",
          title: "Desk Lead",
          status: "idle",
          createdAt: isoAgo(60),
          updatedAt: isoAgo(2),
          labels: { team: "vibesquad", lane: "desk", role: "lead" },
        }]
      : []),
  ];
  const timelineEntries = [
    {
      seqStart: 1,
      seqEnd: 1,
      timestamp: isoAgo(12),
      item: { type: "user_message", text: "Keep reversible UI tweaks moving without making Decide cards." },
    },
    {
      seqStart: 2,
      seqEnd: 2,
      timestamp: isoAgo(11),
      turnOwner: "handoff",
      item: { type: "user_message", owner: false, senderId: "rn-desk-lead", text: "Internal handoff ping from desk lead." },
    },
    {
      seqStart: 3,
      seqEnd: 3,
      timestamp: isoAgo(10),
      turnOwner: "handoff",
      turnEnd: true,
      item: { type: "assistant_message", text: "Acknowledged backstage handoff update." },
    },
    {
      seqStart: 4,
      seqEnd: 4,
      timestamp: isoAgo(3),
      turnEnd: true,
      item: { type: "assistant_message", text: "Ordinary reversible asks now show here as quiet FYI notes instead of opening Decide cards." },
    },
  ];
  const status = {
    ok: true,
    projects: { vibesquad: { waveNumber: 4 }, ...(hubFallback ? { otherproj: { waveNumber: 1 } } : {}) },
    work: [],
    laneNext: {},
    promises: [],
  };
  const requestedLogUrls = [];
  const routeHandlers = [
    ["**/api/teams", (r) => r.fulfill({ json: { teams, folders: [] } })],
    [/\/__vibesquad\/log(?:\?|$)/, (r) => {
      const url = new URL(r.request().url());
      requestedLogUrls.push(`${url.pathname}${url.search}`);
      const lane = url.searchParams.get("lane")?.toLowerCase() ?? "";
      const excludeMetrics = url.searchParams.get("excludeMetrics") === "1";
      const rows = logEntries.filter((e) => {
        if (excludeMetrics && e.type === "metric") return false;
        if (lane && String(e.lane ?? "").toLowerCase() !== lane) return false;
        return true;
      });
      return r.fulfill({ json: rows });
    }],
    ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
    ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: teams.map((t) => t.id) } })],
    ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
    ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({ json: status })],
    [/\/__vibesquad\/bugs\/hits(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
    [/\/__vibesquad\/leave(?:\?|$)/, (r) => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
    [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
    ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: [] } })],
    [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, items: [], proposals: [] } })],
    ["**/__vibesquad/proposals/find?*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
    [/\/__vibesquad\/runner\/suite-progress(?:\?|$)/, (r) => r.fulfill({ json: { available: true, observedAt: NOW, queueTotal: 0, items: [] } })],
    [/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: timelineEntries, hasOlder: false } })],
  ];
  const initScript = `
    localStorage.setItem("vs.skin", "final-mock");
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.theme", "dark");
    localStorage.setItem("vs.timeline.promiseView.v2", "timeline");
    localStorage.setItem("vs.timeline.calm.v1", "0");
    window.EventSource = class {
      constructor() {
        setTimeout(() => {
          this.onopen && this.onopen();
          this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
          this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(agents)} }) });
        }, 0);
      }
      close() {}
    };
  `;
  return { routeHandlers, initScript, requestedLogUrls };
}

test("browser (1440px & 412px): One Chat shows explicit deduped FYI rows outside collapsed backstage with zero controls or chatter leakage", { skip, timeout: 90_000 }, async (t) => {
  const logEntries = [
    {
      ts: isoAgo(9),
      team: "vibesquad",
      lane: "desk",
      agent: "Desk Lead",
      type: "decision",
      chatFyi: true,
      gate: "none",
      text: "FYI — going ahead on lean: Use 6px radius — Keep compact cards?",
    },
    {
      ts: isoAgo(6),
      team: "vibesquad",
      lane: "art",
      agent: "vibesquad-server",
      type: "decision",
      chatFyi: true,
      closeReason: "moved to chat",
      closes: [NY_ID_1],
      text: "FYI — going ahead on lean: Warm neutral border — Soften card contrast? (moved to chat)",
    },
    // Duplicate migrated record -> must dedupe
    {
      ts: isoAgo(5),
      team: "vibesquad",
      lane: "art",
      agent: "vibesquad-server",
      type: "decision",
      chatFyi: true,
      closeReason: "moved to chat",
      closes: [NY_ID_1],
      text: "FYI — going ahead on lean: Warm neutral border — Soften card contrast? (moved to chat)",
    },
    // Must NEVER leak: cross-Squad, unflagged decision, backstage chatter
    {
      ts: isoAgo(4),
      team: "otherproj",
      lane: "desk",
      agent: "Other Lead",
      type: "decision",
      chatFyi: true,
      text: "FYI — going ahead on lean: CROSS_SQUAD_LEAK",
    },
    {
      ts: isoAgo(4),
      team: "vibesquad",
      lane: "desk",
      agent: "Desk Lead",
      type: "decision",
      text: "FYI — going ahead on lean: UNFLAGGED_DECISION_LEAK",
    },
    {
      ts: isoAgo(4),
      team: "vibesquad",
      lane: "desk",
      agent: "Desk Lead",
      type: "handoff",
      chatFyi: true,
      text: "BACKSTAGE_HANDOFF_LEAK",
    },
    {
      ts: isoAgo(4),
      team: "vibesquad",
      lane: "desk",
      agent: "Desk Lead",
      type: "metric",
      text: "METRIC_LEAK",
    },
  ];
  const fixture = makeFyiBrowserFixture({ logEntries });

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    for (const [label, viewport] of [
      ["1440", { width: 1440, height: 900 }],
      ["412", { width: 412, height: 915 }],
    ]) {
      fixture.requestedLogUrls.length = 0;
      const { page } = await openPage({
        contextOptions: { viewport, colorScheme: "dark" },
        initScript: fixture.initScript,
        routeHandlers: fixture.routeHandlers,
        url: `${baseUrl}/?team=vibesquad`,
      });
      const fyiRows = page.locator('[data-testid="one-chat-fyi"]');
      if (viewport.width <= 1090) {
        const phoneChatTab = page.locator("#shell-v2-phone-tab-chat");
        const chatSwitch = page.getByTestId("shell-v2-chat-switch");
        await Promise.race([
          phoneChatTab.waitFor({ state: "visible", timeout: 15_000 }).catch(() => {}),
          chatSwitch.waitFor({ state: "visible", timeout: 15_000 }).catch(() => {}),
        ]);
        if (await phoneChatTab.isVisible().catch(() => false)) {
          await phoneChatTab.click();
        } else if (await chatSwitch.isVisible().catch(() => false)) {
          await chatSwitch.click();
        }
      }
      await fyiRows.nth(1).waitFor({ timeout: 15_000 });
      assert.equal(await fyiRows.count(), 2, `${label}: expected exactly 2 deduped FYI rows`);

      const chatContainer = (await page.locator("#shell-v2-overlord-chat").count()) > 0
        ? page.locator("#shell-v2-overlord-chat")
        : page.locator(".timeline").first();
      const bodyText = await chatContainer.innerText();
      assert.match(bodyText, /Use 6px radius/);
      assert.match(bodyText, /Warm neutral border/);
      assert.match(bodyText, /\(moved to chat\)/);
      assert.equal(bodyText.includes("CROSS_SQUAD_LEAK"), false, `${label}: cross-Squad leak`);
      assert.equal(bodyText.includes("UNFLAGGED_DECISION_LEAK"), false, `${label}: unflagged leak`);
      assert.equal(bodyText.includes("BACKSTAGE_HANDOFF_LEAK"), false, `${label}: handoff leak`);
      assert.equal(bodyText.includes("METRIC_LEAK"), false, `${label}: metric leak`);

      // No controls inside FYI rows.
      const controls = await fyiRows.locator("button, a, input, select, textarea").count();
      assert.equal(controls, 0, `${label}: FYI rows must be read-only with zero controls`);

      // Check lane pills on hub Overlord view.
      assert.equal(await fyiRows.nth(0).getAttribute("data-fyi-lane"), "desk");
      assert.equal(await fyiRows.nth(1).getAttribute("data-fyi-lane"), "art");
      assert.equal(await fyiRows.nth(1).getAttribute("data-moved"), "true");

      // Zero horizontal overflow inside the chat pane and page.
      const overflow = await page.evaluate(() => {
        const chat = document.querySelector("#shell-v2-overlord-chat .timeline") ?? document.querySelector(".timeline");
        return {
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          chatOverflow: chat ? chat.scrollWidth - chat.clientWidth : 0,
        };
      });
      assert.ok(overflow.docOverflow <= 1, `${label}: doc overflow ${overflow.docOverflow}px`);
      assert.ok(overflow.chatOverflow <= 1, `${label}: chat timeline overflow ${overflow.chatOverflow}px`);

      assert.ok(
        fixture.requestedLogUrls.some((u) => u === "/__vibesquad/log?team=vibesquad&excludeMetrics=1"),
        `${label}: expected Squad-wide excludeMetrics=1 log URL, got ${JSON.stringify(fixture.requestedLogUrls)}`,
      );

      if (SHOTS) {
        fs.mkdirSync(SHOTS, { recursive: true });
        await page.screenshot({ path: path.join(SHOTS, `chat-fyi-${label}.png`), fullPage: false });
      }
    }
  });
});

test("browser (1440px): lane fallback chat stays scoped to the hub Overlord's own Squad", { skip, timeout: 60_000 }, async (t) => {
  const logEntries = [
    {
      ts: isoAgo(7),
      team: "vibesquad",
      lane: "desk",
      agent: "Desk Lead",
      type: "decision",
      chatFyi: true,
      text: "FYI — going ahead on lean: Hub Squad FYI",
    },
    {
      ts: isoAgo(6),
      team: "otherproj",
      lane: "hub",
      agent: "Other Lead",
      type: "decision",
      chatFyi: true,
      text: "FYI — going ahead on lean: OTHER_PROJECT_LEAK",
    },
  ];
  const fixture = makeFyiBrowserFixture({ logEntries, hubFallback: true });
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: fixture.initScript,
      routeHandlers: fixture.routeHandlers,
      url: `${baseUrl}/?team=otherproj`,
    });
    const fallbackBtn = page.getByTestId("shell-v2-message-other");
    await fallbackBtn.waitFor({ timeout: 15_000 });
    await fallbackBtn.click();
    const fyiRows = page.locator('[data-testid="one-chat-fyi"]');
    await fyiRows.first().waitFor({ timeout: 15_000 });
    assert.equal(await fyiRows.count(), 1);
    const text = await page.locator("#shell-v2-overlord-chat").innerText();
    assert.match(text, /Hub Squad FYI/);
    assert.equal(text.includes("OTHER_PROJECT_LEAK"), false);
    assert.ok(
      fixture.requestedLogUrls.some((u) => u === "/__vibesquad/log?team=vibesquad&excludeMetrics=1"),
      `expected hub Overlord's own Squad log URL, got ${JSON.stringify(fixture.requestedLogUrls)}`,
    );
    assert.equal(
      fixture.requestedLogUrls.some((u) => u.includes("team=otherproj") && u.includes("excludeMetrics=1")),
      false,
      `FYI fetch must never request viewed project's log in hub fallback: ${JSON.stringify(fixture.requestedLogUrls)}`,
    );
  });
});
