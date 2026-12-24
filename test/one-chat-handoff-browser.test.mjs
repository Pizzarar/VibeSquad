import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const teams = [
  {
    id: "vibesquad",
    name: "VibeSquad",
    color: "#9b72e8",
    paths: ["VibeSquad"],
    lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] }],
  },
  {
    id: "otherproj",
    name: "OtherProj",
    color: "#4da3ff",
    paths: ["OtherProj"],
    lanes: [{ id: "otherproj", name: "OtherProj", hub: true, paths: ["OtherProj"] }],
  },
];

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
  title: "(old) Hub1",
  status: "closed",
  archivedAt: "2026-12-24T19:10:00.000Z",
  model: "claude-opus-4-6",
  cwd: "/workspace/VibeSquad",
  provider: "claude",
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
const LEAD_3 = {
  id: "rn-lead-3",
  title: "★ HUB ord3",
  status: "idle",
  model: "claude-opus-4-6",
  cwd: "/workspace/VibeSquad",
  provider: "claude",
  labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "3", "vs.handoff-from": "rn-lead-2" },
};
const OTHER_LEAD = {
  id: "rn-other-1",
  title: "★ OTH ord1",
  status: "idle",
  model: "claude-opus-4-6",
  cwd: "/workspace/OtherProj",
  provider: "claude",
  labels: { team: "otherproj", lane: "otherproj", role: "lead", ord: "1" },
};

const HANDOFF_PACKET = [
  "You are ★ HUB ord2, the successor lead for lane `vibesquad` (handoff trigger=cap from rn-lead-1).",
  'The previous lead (★ HUB ord1) has already been retired to "(old) Hub1".',
  "",
  "--- BEGIN HANDOFF PACKET (~/.vibesquad/teams/vibesquad/packet-vibesquad.md) ---",
  "# Internal Handoff Packet",
  "SECRET_PACKET_BODY_SHOULD_NEVER_SHOW",
  "--- END HANDOFF PACKET ---",
].join("\n");

const HANDOFF_PACKET_3 = [
  "You are ★ HUB ord3, the successor lead for lane `vibesquad` (handoff trigger=cap from rn-lead-2).",
  "--- BEGIN HANDOFF PACKET (~/.vibesquad/teams/vibesquad/packet-vibesquad.md) ---",
  "PACKET_THREE_HIDDEN",
  "--- END HANDOFF PACKET ---",
].join("\n");

const mkTimeline = (baseIso, events) =>
  toTimeline(events.map((ev, seq) => ({ ...ev, seq, ts: Date.parse(baseIso) + seq * 20_000 })));

const timelines = {
  "rn-lead-0": mkTimeline("2026-12-24T18:00:00Z", [
    { type: "input", owner: true, text: "Earliest question from ord0" },
    { type: "output", text: "Earliest answer from ord0." },
    { type: "turn_done" },
  ]),
  "rn-lead-1": mkTimeline("2026-12-24T19:00:00Z", [
    { type: "input", owner: true, text: "What did the conference models say about our chat layout?" },
    { type: "output", text: "All three models agreed: keep the chat docked on the right across handoffs." },
    { type: "turn_done" },
    { type: "input", senderId: "rn-bug-1", text: "Watch ping: bug-1234 green" },
    { type: "output", text: "Logged bug-1234 completion." },
    { type: "turn_done" },
    { type: "input", owner: true, text: "Great, keep the shortlist coming." },
    { type: "output", text: "Will post it right here." },
    { type: "turn_done" },
  ]),
  "rn-lead-2": mkTimeline("2026-12-24T19:10:00Z", [
    // No owner field: matches runner/runner.mjs:1228 spawn input logging.
    { type: "input", text: HANDOFF_PACKET },
    { type: "output", text: "Taken over as ord2." },
    { type: "turn_done" },
  ]),
  "rn-lead-3": mkTimeline("2026-12-24T19:20:00Z", [
    { type: "input", text: HANDOFF_PACKET_3 },
    { type: "output", text: "Taken over as ord3." },
    { type: "turn_done" },
  ]),
  "rn-other-1": mkTimeline("2026-12-24T19:05:00Z", [
    { type: "input", owner: true, text: "Other project hello" },
    { type: "output", text: "Other project reply." },
    { type: "turn_done" },
  ]),
};

const agentsById = {
  "rn-lead-0": LEAD_0,
  "rn-lead-1": LEAD_1,
  "rn-lead-2": LEAD_2,
  "rn-lead-3": LEAD_3,
  "rn-other-1": OTHER_LEAD,
};

test("One Chat shows real exchanges across handoffs, hides packet, folds backstage, lazily loads ord0, sends to live lead, keeps draft on live handoff, and isolates projects", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const timelineLoads = [];
    const sentInputs = [];
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1600, height: 900 }, colorScheme: "dark" },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: ${JSON.stringify([LEAD_2, OTHER_LEAD])} });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          const { pathname } = url;
          const inputMatch = pathname.match(/\/runner\/agents\/([^/]+)\/input$/);
          if (inputMatch && req.method() === "POST") {
            const body = req.postDataJSON();
            sentInputs.push({ agentId: decodeURIComponent(inputMatch[1]), text: body?.text });
            return route.fulfill({ json: { ok: true } });
          }
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            timelineLoads.push(id);
            return route.fulfill({ json: { entries: timelines[id] ?? [], hasOlder: false } });
          }
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) {
            const id = decodeURIComponent(agMatch[1]);
            if (agentsById[id]) return route.fulfill({ json: { agent: agentsById[id], project: null } });
            return route.fulfill({ status: 404, json: { error: "no such agent" } });
          }
          if (pathname.endsWith("/runner/agents")) {
            const archived = url.searchParams.get("archived") === "1";
            return route.fulfill({ json: { enabled: true, agents: archived ? [LEAD_0, LEAD_1] : [LEAD_2, OTHER_LEAD] } });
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

    // 1. Predecessor exchange is visible, packet text is NOT, quiet pickup divider IS visible.
    await chat.getByText("All three models agreed").waitFor();
    await chat.getByText("Taken over as ord2.").waitFor();
    const text1 = await chat.innerText();
    assert.match(text1, /What did the conference models say about our chat layout\?/);
    assert.match(text1, /Great, keep the shortlist coming\./);
    assert.match(text1, /Overlord picked up where it left off/);
    assert.doesNotMatch(text1, /BEGIN HANDOFF PACKET/);
    assert.doesNotMatch(text1, /SECRET_PACKET_BODY_SHOULD_NEVER_SHOW/);

    // Order check: ord1 exchange appears above divider, which appears above ord2 reply.
    assert.ok(text1.indexOf("All three models agreed") < text1.indexOf("Overlord picked up where it left off"));
    assert.ok(text1.indexOf("Overlord picked up where it left off") < text1.indexOf("Taken over as ord2."));

    // 2. Backstage watch ping from ord1 stays folded.
    assert.equal(await chat.getByRole("button", { name: /1 backstage check-in handled/ }).count(), 1);
    assert.equal(await chat.getByText("Logged bug-1234 completion.").count(), 0);

    // 3. Lazy loading: ord0 was NOT fetched yet until the owner asks for older messages.
    assert.equal(timelineLoads.includes("rn-lead-0"), false, "ord0 must load lazily, not up front");
    await chat.getByTestId("tl-load-older-btn").click();
    await chat.getByText("Earliest answer from ord0.").waitFor();
    assert.equal(timelineLoads.includes("rn-lead-0"), true);

    // 4. Sending goes to the live lead (rn-lead-2), never an archived predecessor.
    const box = chat.getByRole("textbox", { name: /Message Overlord/i });
    await box.fill("Ping to live ord2");
    const send1 = page.waitForRequest((req) => req.method() === "POST" && /\/runner\/agents\/[^/]+\/input$/.test(new URL(req.url()).pathname));
    await chat.getByRole("button", { name: "Send", exact: true }).click();
    await send1;
    assert.equal(sentInputs.at(-1)?.agentId, "rn-lead-2");
    assert.equal(sentInputs.at(-1)?.text, "Ping to live ord2");

    // 5. Live handoff while chat is open: unsent draft survives, messages stay on screen, send goes to rn-lead-3.
    await box.fill("Draft surviving live handoff");
    const retired2 = { ...LEAD_2, status: "closed", archivedAt: "2026-12-24T19:20:00.000Z", labels: { ...LEAD_2.labels, role: "former-lead" } };
    agentsById["rn-lead-2"] = retired2;
    await page.evaluate(
      (nextAgents) => window.__emitRunner({ kind: "roster", agents: nextAgents }),
      [LEAD_3, OTHER_LEAD],
    );
    await chat.getByText("Taken over as ord3.").waitFor();
    const afterHandoff = await chat.innerText();
    assert.match(afterHandoff, /All three models agreed/);
    assert.doesNotMatch(afterHandoff, /PACKET_THREE_HIDDEN/);
    assert.equal(await box.inputValue(), "Draft surviving live handoff");
    assert.equal(await chat.getByTestId("tl-empty-indicator").count(), 0);
    const send2 = page.waitForRequest((req) => req.method() === "POST" && /\/runner\/agents\/[^/]+\/input$/.test(new URL(req.url()).pathname));
    await chat.getByRole("button", { name: "Send", exact: true }).click();
    await send2;
    assert.equal(sentInputs.at(-1)?.agentId, "rn-lead-3");
    assert.equal(sentInputs.at(-1)?.text, "Draft surviving live handoff");

    // 6. Switching projects never mixes chats.
    await page.goto(`${baseUrl}/?team=otherproj`);
    await chat.getByText("Other project reply.").waitFor();
    const otherText = await chat.innerText();
    assert.doesNotMatch(otherText, /All three models agreed/);
    assert.doesNotMatch(otherText, /Earliest answer from ord0/);
  });
});

test("restarted-from lead shows predecessor, enforces team+lane isolation, and mixed handoff -> provider switch (with stale handoff-from) -> handoff keeps order", { skip }, async (t) => {
  const m0 = {
    id: "rn-mix-0", title: "(old) Mix0", status: "closed", archivedAt: "2026-12-24T18:00:00Z",
    model: "gemini-3-pro", cwd: "/workspace/VibeSquad", provider: "gemini",
    labels: { team: "vibesquad", lane: "vibesquad", role: "former-lead", ord: "0" },
  };
  const m1 = {
    id: "rn-mix-1", title: "(old) Mix1", status: "closed", archivedAt: "2026-12-24T18:10:00Z",
    model: "claude-opus-4-6", cwd: "/workspace/VibeSquad", provider: "claude",
    labels: { team: "vibesquad", lane: "vibesquad", role: "former-lead", ord: "1", "vs.handoff-from": "rn-mix-0" },
  };
  const m2 = {
    id: "rn-mix-2", title: "(old) Mix2", status: "closed", archivedAt: "2026-12-24T18:20:00Z",
    model: "gpt-5.4", cwd: "/workspace/VibeSquad", provider: "codex",
    // Persisted provider-switch lead with stale inherited vs.handoff-from: rn-mix-0.
    labels: {
      team: "vibesquad", lane: "vibesquad", role: "former-lead", ord: "2",
      "vs.handoff-from": "rn-mix-0",
      "vs.restarted-from": "rn-mix-1",
      "vs.restart-reason": "provider-switch",
    },
  };
  const m3 = {
    id: "rn-mix-3", title: "★ MIX ord3", status: "idle",
    model: "claude-opus-4-6", cwd: "/workspace/VibeSquad", provider: "claude",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "3", "vs.handoff-from": "rn-mix-2" },
  };
  const restartOnlyLead = {
    id: "rn-rst-1", title: "★ OTH rst1", status: "idle",
    model: "gpt-5.4", cwd: "/workspace/OtherProj", provider: "codex",
    labels: { team: "otherproj", lane: "otherproj", role: "lead", ord: "2", "vs.restarted-from": "rn-rst-0" },
  };
  const restartOnlyPred = {
    id: "rn-rst-0", title: "(old) Oth0", status: "closed", archivedAt: "2026-12-24T18:05:00Z",
    model: "claude-opus-4-6", cwd: "/workspace/OtherProj", provider: "claude",
    labels: { team: "otherproj", lane: "otherproj", role: "former-lead", ord: "1" },
  };
  const crossTeamLead = {
    id: "rn-cross-1", title: "★ OTH cross1", status: "idle",
    model: "gpt-5.4", cwd: "/workspace/OtherProj", provider: "codex",
    labels: { team: "otherproj", lane: "otherproj", role: "lead", ord: "3", "vs.restarted-from": "rn-mix-0" },
  };

  const mixAgents = {
    "rn-mix-0": m0, "rn-mix-1": m1, "rn-mix-2": m2, "rn-mix-3": m3,
    "rn-rst-0": restartOnlyPred, "rn-rst-1": restartOnlyLead, "rn-cross-1": crossTeamLead,
  };
  const mixTimelines = {
    "rn-mix-0": mkTimeline("2026-12-24T18:00:00Z", [
      { type: "input", owner: true, text: "Mix zero ask" },
      { type: "output", text: "Mix zero reply" },
      { type: "turn_done" },
    ]),
    "rn-mix-1": mkTimeline("2026-12-24T18:10:00Z", [
      { type: "input", text: "Hidden mix1 boot prompt" },
      { type: "output", text: "Mix one reply" },
      { type: "turn_done" },
    ]),
    "rn-mix-2": mkTimeline("2026-12-24T18:20:00Z", [
      { type: "input", text: "Mix two switch ask" },
      { type: "output", text: "Mix two reply" },
      { type: "turn_done" },
    ]),
    "rn-mix-3": mkTimeline("2026-12-24T18:30:00Z", [
      { type: "input", text: "Hidden mix3 boot prompt" },
      { type: "output", text: "Mix three reply" },
      { type: "turn_done" },
    ]),
    "rn-rst-0": mkTimeline("2026-12-24T18:05:00Z", [
      { type: "input", owner: true, text: "Restart pred ask" },
      { type: "output", text: "Restart pred reply" },
      { type: "turn_done" },
    ]),
    "rn-rst-1": mkTimeline("2026-12-24T18:15:00Z", [
      { type: "input", owner: true, text: "Restart live ask" },
      { type: "output", text: "Restart live reply" },
      { type: "turn_done" },
    ]),
    "rn-cross-1": mkTimeline("2026-12-24T18:25:00Z", [
      { type: "input", owner: true, text: "Cross live ask" },
      { type: "output", text: "Cross live reply" },
      { type: "turn_done" },
    ]),
  };

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let liveRoster = [m3, restartOnlyLead];
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1600, height: 900 }, colorScheme: "dark" },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: ${JSON.stringify(liveRoster)} });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            return route.fulfill({ json: { entries: mixTimelines[id] ?? [], hasOlder: false } });
          }
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) {
            const id = decodeURIComponent(agMatch[1]);
            if (mixAgents[id]) return route.fulfill({ json: { agent: mixAgents[id], project: null } });
            return route.fulfill({ status: 404, json: { error: "no such agent" } });
          }
          if (pathname.endsWith("/runner/agents")) {
            const archived = url.searchParams.get("archived") === "1";
            return route.fulfill({ json: { enabled: true, agents: archived ? [m0, m1, m2, restartOnlyPred] : liveRoster } });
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

    // 1. Mixed chain: rn-mix-3 (handoff-from rn-mix-2) -> rn-mix-2 (provider-switch from rn-mix-1, stale handoff-from rn-mix-0) -> rn-mix-1 -> rn-mix-0.
    await page.goto(`${baseUrl}/?team=vibesquad`);
    const chat = page.locator("#shell-v2-overlord-chat");
    await chat.getByText("Mix three reply").waitFor();
    await chat.getByText("Mix two reply").waitFor();
    assert.equal(await chat.getByTestId("tl-load-older-btn").count(), 1);
    await chat.getByTestId("tl-load-older-btn").click();
    await chat.getByText("Mix one reply").waitFor();
    await chat.getByTestId("tl-load-older-btn").click();
    await chat.getByText("Mix zero reply").waitFor();

    const text = await chat.innerText();
    assert.doesNotMatch(text, /Hidden mix1 boot prompt/);
    assert.doesNotMatch(text, /Hidden mix3 boot prompt/);
    const idx0 = text.indexOf("Mix zero reply");
    const idx1 = text.indexOf("Mix one reply");
    const idx2 = text.indexOf("Mix two reply");
    const idx3 = text.indexOf("Mix three reply");
    assert.ok(idx0 >= 0 && idx0 < idx1 && idx1 < idx2 && idx2 < idx3, `expected order 0<1<2<3, got ${[idx0, idx1, idx2, idx3]}`);
    assert.equal(text.split("Mix zero reply").length - 1, 1, "rn-mix-0 must not appear twice");
    assert.equal(text.split("Mix one reply").length - 1, 1, "rn-mix-1 must not appear twice");
    assert.equal(text.split("Mix two reply").length - 1, 1, "rn-mix-2 must not appear twice");
    assert.equal(await chat.getByTestId("tl-provider-switch-row").count(), 1);

    // 2. Lead with vs.restarted-from and NO vs.handoff-from shows its predecessor chat.
    await page.goto(`${baseUrl}/?team=otherproj`);
    await chat.getByText("Restart live reply").waitFor();
    await chat.getByText("Restart pred reply").waitFor();
    const rstText = await chat.innerText();
    assert.ok(rstText.indexOf("Restart pred reply") < rstText.indexOf("Restart live reply"));

    // 3. Same team+lane isolation still holds for vs.restarted-from pointing to another team.
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), [m3, crossTeamLead]);
    await chat.getByText("Cross live reply").waitFor();
    assert.doesNotMatch(await chat.innerText(), /Mix zero reply/);
  });
});

test("tail page on a handoff successor never hides a real older plain user message", { skip }, async (t) => {
  const tailPred = {
    id: "rn-tail-1", title: "(old) Tail1", status: "closed", archivedAt: "2026-12-24T19:00:00Z",
    model: "claude-opus-4-6", cwd: "/workspace/VibeSquad", provider: "claude",
    labels: { team: "vibesquad", lane: "vibesquad", role: "former-lead", ord: "1", "vs.handoff-from": "rn-tail-0" },
  };
  const tailLive = {
    id: "rn-tail-2", title: "★ TAIL ord2", status: "idle",
    model: "gpt-5.4", cwd: "/workspace/VibeSquad", provider: "codex",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "2", "vs.handoff-from": "rn-tail-1" },
  };
  const tailEntries = mkTimeline("2026-12-24T18:50:00Z", [
    { type: "input", text: "TAIL_PAGE_FIRST_REAL_MESSAGE_MUST_STAY_VISIBLE" },
    { type: "output", text: "TAIL_PAGE_REPLY" },
    { type: "turn_done" },
  ]);
  const liveEntries = mkTimeline("2026-12-24T19:10:00Z", [
    { type: "input", text: "Hidden tail live boot prompt" },
    { type: "output", text: "Tail live ready." },
    { type: "turn_done" },
  ]);

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1600, height: 900 }, colorScheme: "dark" },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: ${JSON.stringify([tailLive])} });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const url = new URL(route.request().url());
          const { pathname } = url;
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            if (id === "rn-tail-1") return route.fulfill({ json: { entries: tailEntries, hasOlder: true, startCursor: { epoch: "2026-12-24T18:50:00.000Z", seq: 40 } } });
            if (id === "rn-tail-2") return route.fulfill({ json: { entries: liveEntries, hasOlder: false } });
            return route.fulfill({ json: { entries: [], hasOlder: false } });
          }
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) {
            const id = decodeURIComponent(agMatch[1]);
            if (id === "rn-tail-1") return route.fulfill({ json: { agent: tailPred, project: null } });
            if (id === "rn-tail-2") return route.fulfill({ json: { agent: tailLive, project: null } });
            return route.fulfill({ status: 404, json: { error: "no such agent" } });
          }
          if (pathname.endsWith("/runner/agents")) {
            const archived = url.searchParams.get("archived") === "1";
            return route.fulfill({ json: { enabled: true, agents: archived ? [tailPred] : [tailLive] } });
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
    await chat.getByText("Tail live ready.").waitFor();
    await chat.getByText("TAIL_PAGE_REPLY").waitFor();
    const text = await chat.innerText();
    assert.match(text, /TAIL_PAGE_FIRST_REAL_MESSAGE_MUST_STAY_VISIBLE/);
    assert.doesNotMatch(text, /Hidden tail live boot prompt/);
  });
});

test("live handoff resets sendError, busy, and lastSteered without losing draft, and restores late failed sends/queues to successor draft", { skip }, async (t) => {
  const s1 = {
    id: "rn-st-1", title: "★ ST ord1", status: "idle",
    model: "claude-opus-4-6", cwd: "/workspace/VibeSquad", provider: "claude",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1" },
  };
  const s2 = {
    id: "rn-st-2", title: "★ ST ord2", status: "running",
    model: "gpt-5.4", cwd: "/workspace/VibeSquad", provider: "codex",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "2", "vs.handoff-from": "rn-st-1" },
  };
  const s3 = {
    id: "rn-st-3", title: "★ ST ord3", status: "running",
    model: "claude-opus-4-6", cwd: "/workspace/VibeSquad", provider: "claude",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "3", "vs.handoff-from": "rn-st-2" },
  };
  const s4 = {
    id: "rn-st-4", title: "★ ST ord4", status: "idle",
    model: "gpt-5.4", cwd: "/workspace/VibeSquad", provider: "codex",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "4", "vs.handoff-from": "rn-st-3" },
  };
  const s5 = {
    id: "rn-st-5", title: "★ ST ord5", status: "idle",
    model: "claude-opus-4-6", cwd: "/workspace/VibeSquad", provider: "claude",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "5", "vs.handoff-from": "rn-st-4" },
  };
  const s6 = {
    id: "rn-st-6", title: "★ ST ord6", status: "idle",
    model: "gpt-5.4", cwd: "/workspace/VibeSquad", provider: "codex",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "6", "vs.handoff-from": "rn-st-5" },
  };
  const s7 = {
    id: "rn-st-7", title: "★ ST ord7", status: "idle",
    model: "claude-opus-4-6", cwd: "/workspace/VibeSquad", provider: "claude",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "7", "vs.handoff-from": "rn-st-6" },
  };
  const stAgents = { "rn-st-1": s1, "rn-st-2": s2, "rn-st-3": s3, "rn-st-4": s4, "rn-st-5": s5, "rn-st-6": s6, "rn-st-7": s7 };
  const stTimelines = {
    "rn-st-1": mkTimeline("2026-12-24T19:00:00Z", [{ type: "output", text: "State one ready." }, { type: "turn_done" }]),
    "rn-st-2": mkTimeline("2026-12-24T19:05:00Z", [{ type: "input", text: "boot2" }, { type: "output", text: "State two ready." }, { type: "turn_done" }]),
    "rn-st-3": mkTimeline("2026-12-24T19:10:00Z", [{ type: "input", text: "boot3" }, { type: "output", text: "State three ready." }, { type: "turn_done" }]),
    "rn-st-4": mkTimeline("2026-12-24T19:15:00Z", [{ type: "input", text: "boot4" }, { type: "output", text: "State four ready." }, { type: "turn_done" }]),
    "rn-st-5": mkTimeline("2026-12-24T19:20:00Z", [{ type: "input", text: "boot5" }, { type: "output", text: "State five ready." }, { type: "turn_done" }]),
    "rn-st-6": mkTimeline("2026-12-24T19:25:00Z", [{ type: "input", text: "boot6" }, { type: "output", text: "State six ready." }, { type: "turn_done" }]),
    "rn-st-7": mkTimeline("2026-12-24T19:30:00Z", [{ type: "input", text: "boot7" }, { type: "output", text: "State seven ready." }, { type: "turn_done" }]),
  };

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let releaseSt3Send;
    let markSt3Started;
    const st3Started = new Promise((r) => { markSt3Started = r; });
    let releaseSt4Send;
    let markSt4Started;
    const st4Started = new Promise((r) => { markSt4Started = r; });
    let releaseSt5QueueSend;
    let markSt5QueueStarted;
    const st5QueueStarted = new Promise((r) => { markSt5QueueStarted = r; });
    const sent = [];

    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1600, height: 900 }, colorScheme: "dark" },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: ${JSON.stringify([s1])} });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          const { pathname } = url;
          const inputMatch = pathname.match(/\/runner\/agents\/([^/]+)\/input$/);
          if (inputMatch && req.method() === "POST") {
            const id = decodeURIComponent(inputMatch[1]);
            const body = req.postDataJSON();
            sent.push({ id, text: body?.text });
            if (id === "rn-st-1") return route.fulfill({ status: 500, json: { error: "old lead failed" } });
            if (id === "rn-st-2") return route.fulfill({ json: { ok: true } });
            if (id === "rn-st-3") {
              markSt3Started();
              await new Promise((r) => { releaseSt3Send = r; });
              return route.fulfill({ status: 500, json: { error: "late old lead error" } });
            }
            if (id === "rn-st-4" && body?.text === "Lost if empty") {
              markSt4Started();
              await new Promise((r) => { releaseSt4Send = r; });
              return route.fulfill({ status: 500, json: { error: "late st4 error" } });
            }
            if (id === "rn-st-5" && body?.text === "Queued msg") {
              markSt5QueueStarted();
              await new Promise((r) => { releaseSt5QueueSend = r; });
              return route.fulfill({ status: 500, json: { error: "late st5 queue error" } });
            }
            return route.fulfill({ json: { ok: true } });
          }
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) {
            const id = decodeURIComponent(tlMatch[1]);
            return route.fulfill({ json: { entries: stTimelines[id] ?? [], hasOlder: false } });
          }
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) {
            const id = decodeURIComponent(agMatch[1]);
            if (stAgents[id]) return route.fulfill({ json: { agent: stAgents[id], project: null } });
            return route.fulfill({ status: 404, json: { error: "no such agent" } });
          }
          if (pathname.endsWith("/runner/agents")) {
            return route.fulfill({ json: { enabled: true, agents: [] } });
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
    await chat.getByText("State one ready.").waitFor();
    const box = chat.getByRole("textbox", { name: /Message Overlord/i });

    // 1. Trigger sendError on rn-st-1, keep draft, hand off to rn-st-2: sendError clears, draft survives.
    await box.fill("Fail on st1");
    await chat.getByRole("button", { name: "Send", exact: true }).click();
    await chat.getByTestId("send-error").waitFor();
    await box.fill("Draft surviving st1->st2");
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), [s2]);
    await chat.getByText("State two ready.").waitFor();
    assert.equal(await chat.getByTestId("send-error").count(), 0, "sendError must clear on handoff");
    assert.equal(await box.inputValue(), "Draft surviving st1->st2");

    // 2. Steer on running rn-st-2 (queue -> Send this now) -> steered-chip appears;
    //    hand off to ALSO-running rn-st-3 -> steered-chip clears.
    await chat.getByRole("button", { name: "Send", exact: true }).click();
    await chat.getByTestId("composer-send-now-btn").click();
    await chat.getByTestId("steered-chip").waitFor();
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), [s3]);
    await chat.getByText("State three ready.").waitFor();
    assert.equal(await chat.getByTestId("steered-chip").count(), 0, "lastSteered must reset on handoff even when new lead is running");

    // 3. Non-empty draft case: in-flight send on rn-st-3; owner types draft on rn-st-4 before handoff;
    //    late failure of rn-st-3 restores old text WITHOUT overwriting rn-st-4's draft, shows one quiet notice,
    //    never resends automatically, and leaves rn-st-4's busy/lock state untouched.
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), [{ ...s3, status: "idle" }]);
    await box.fill("In-flight to st3");
    await chat.getByRole("button", { name: "Send", exact: true }).click();
    await st3Started;
    await box.fill("Draft on st4");
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), [s4]);
    await chat.getByText("State four ready.").waitFor();
    assert.equal(await box.inputValue(), "Draft on st4");
    const sendBtn = chat.getByRole("button", { name: "Send", exact: true });
    assert.equal(await sendBtn.isDisabled(), false, "busy must reset on handoff");

    // Now fail the old rn-st-3 request late.
    releaseSt3Send();
    await chat.getByTestId("late-send-notice").waitFor();
    assert.match(await chat.getByTestId("late-send-notice").innerText(), /wasn't delivered/i);
    assert.equal(await chat.getByTestId("send-error").count(), 0, "late error uses quiet notice, not send-error with Retry");
    assert.equal(await box.inputValue(), "In-flight to st3\nDraft on st4", "both undelivered text and new draft kept without overwriting");
    assert.equal(await sendBtn.isDisabled(), false, "late failure must not leave new lead busy");
    assert.equal(sent.filter((x) => x.id === "rn-st-4").length, 0, "must never auto-send to successor");

    // Sending now goes cleanly to rn-st-4 and clears the quiet notice.
    const send4 = page.waitForRequest((req) => req.method() === "POST" && /\/runner\/agents\/rn-st-4\/input$/.test(new URL(req.url()).pathname));
    await sendBtn.click();
    await send4;
    assert.equal(sent.at(-1)?.id, "rn-st-4");
    assert.equal(sent.at(-1)?.text, "In-flight to st3\nDraft on st4");
    assert.equal(await chat.getByTestId("late-send-notice").count(), 0);

    // 4. Empty draft case + image preservation: send text + image on rn-st-4, hand off to rn-st-5 with empty draft;
    //    late failure restores text and keeps exactly one image on rn-st-5 without auto-sending.
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    await chat.locator('input[type="file"]').setInputFiles({
      name: "pic.png",
      mimeType: "image/png",
      buffer: Buffer.from(pngBase64, "base64"),
    });
    await chat.locator(".composer-thumb").waitFor();
    await box.fill("Lost if empty");
    await sendBtn.click();
    await st4Started;
    assert.equal(await box.inputValue(), "");
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), [s5]);
    await chat.getByText("State five ready.").waitFor();
    assert.equal(await box.inputValue(), "");
    releaseSt4Send();
    await chat.getByTestId("late-send-notice").waitFor();
    assert.equal(await box.inputValue(), "Lost if empty", "undelivered text restored into empty successor draft");
    assert.equal(await chat.locator(".composer-thumb").count(), 1, "image preserved on successor without duplicating");
    assert.equal(await sendBtn.isDisabled(), false, "late failure must not leave rn-st-5 busy");
    assert.equal(sent.filter((x) => x.id === "rn-st-5").length, 0, "must never auto-send to rn-st-5");
    await chat.locator(".composer-thumb-remove").click();
    await box.fill("");

    // 5. Queue send-now late failure across handoff: queued message on running rn-st-5 is flushed,
    //    hands off to idle rn-st-6, then fails late -> restored to rn-st-6's draft, NOT stranded/pruned or auto-sent.
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), [{ ...s5, status: "running" }]);
    await box.fill("Queued msg");
    await sendBtn.click();
    await chat.getByTestId("composer-queued-banner").waitFor();
    await chat.getByTestId("composer-send-now-btn").click();
    await st5QueueStarted;
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), [s6]);
    await chat.getByText("State six ready.").waitFor();
    releaseSt5QueueSend();
    await chat.getByTestId("late-send-notice").waitFor();
    await page.waitForTimeout(150);
    assert.equal(await box.inputValue(), "Queued msg", "failed queued flush restores to successor draft");
    assert.equal(await chat.getByTestId("composer-queued-banner").count(), 0, "not re-queued onto old or new lead");
    assert.equal(sent.filter((x) => x.id === "rn-st-6").length, 0, "must never auto-send queued message to idle successor");
    const qStoreAfter5 = await page.evaluate(() => localStorage.getItem("vs.composer-queue") || "{}");
    assert.ok(!JSON.parse(qStoreAfter5)["rn-st-5"], "nothing stranded on archived rn-st-5");

    // 6. Unsent queued message sitting on running rn-st-6 when handoff to idle rn-st-7 occurs:
    //    moves into rn-st-7's draft instead of being stranded/pruned or auto-sent.
    await box.fill("");
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), [{ ...s6, status: "running" }]);
    await box.fill("Pending before handoff");
    await sendBtn.click();
    await chat.getByTestId("composer-queued-banner").waitFor();
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), [s7]);
    await chat.getByText("State seven ready.").waitFor();
    await page.waitForTimeout(150);
    assert.equal(await box.inputValue(), "Pending before handoff");
    assert.equal(await chat.getByTestId("composer-queued-banner").count(), 0);
    assert.equal(sent.filter((x) => x.id === "rn-st-7").length, 0, "must never auto-send pending queue to idle successor");
    await chat.getByTestId("late-send-notice").waitFor();
  });
});

test("queued-moved notice appears once when the drawer is already open on the successor lead", { skip }, async (t) => {
  const oldLead = {
    id: "rn-ao-old", title: "(old) AO1", status: "running",
    model: "claude-opus-4-6", cwd: "/workspace/VibeSquad", provider: "claude",
    labels: { team: "vibesquad", lane: "vibesquad", role: "former-lead", ord: "1" },
  };
  const liveSucc = {
    id: "rn-ao-succ", title: "★ AO ord2", status: "idle",
    model: "gpt-5.4", cwd: "/workspace/VibeSquad", provider: "codex",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "2", "vs.handoff-from": "rn-ao-old" },
  };
  const aoAgents = { "rn-ao-old": oldLead, "rn-ao-succ": liveSucc };
  const aoTimelines = {
    "rn-ao-old": mkTimeline("2026-12-24T19:00:00Z", [{ type: "output", text: "Old ready." }, { type: "turn_done" }]),
    "rn-ao-succ": mkTimeline("2026-12-24T19:05:00Z", [{ type: "input", text: "boot" }, { type: "output", text: "Successor already open." }, { type: "turn_done" }]),
  };
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const sent = [];
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1400, height: 900 }, colorScheme: "dark" },
      defaultTimeout: 10_000,
      initScript: `
        for (const [k, v] of [["vs.vibePicked", "1"], ["vs.shell", "v2"], ["vs.firstRunDone", "1"], ["vs.skin", "final-mock"]]) localStorage.setItem(k, v);
        localStorage.setItem("vs.composer-queue", JSON.stringify({ "rn-ao-old": [{ id: "q1", text: "Rescued while open", createdAt: 1 }] }));
        window.EventSource = class {
          constructor() {
            window.__emitRunner = ev => this.onmessage?.({ data: JSON.stringify(ev) });
            setTimeout(() => {
              this.onopen?.();
              window.__emitRunner({ kind: "roster", agents: ${JSON.stringify([oldLead, liveSucc])} });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\//, async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          const { pathname } = url;
          if (/\/runner\/agents\/[^/]+\/input$/.test(pathname) && req.method() === "POST") {
            sent.push(req.postDataJSON());
            return route.fulfill({ json: { ok: true } });
          }
          const tlMatch = pathname.match(/\/runner\/agents\/([^/]+)\/timeline$/);
          if (tlMatch) return route.fulfill({ json: { entries: aoTimelines[decodeURIComponent(tlMatch[1])] ?? [], hasOlder: false } });
          const agMatch = pathname.match(/\/runner\/agents\/([^/]+)$/);
          if (agMatch) {
            const ag = aoAgents[decodeURIComponent(agMatch[1])];
            return ag ? route.fulfill({ json: { agent: ag, project: null } }) : route.fulfill({ status: 404, json: { error: "missing" } });
          }
          if (pathname.endsWith("/runner/agents")) return route.fulfill({ json: { enabled: true, agents: [] } });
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
    const box = chat.getByRole("textbox", { name: /Message Overlord/i });
    await chat.getByText("Successor already open.").waitFor();
    assert.equal(await chat.getByTestId("late-send-notice").count(), 0, "not rescued while old lead is still running");
    await page.evaluate((next) => window.__emitRunner({ kind: "roster", agents: next }), [liveSucc]);
    await chat.getByTestId("late-send-notice").waitFor();
    assert.match(await chat.getByTestId("late-send-notice").innerText(), /wasn't sent before the handoff/i);
    assert.equal(await box.inputValue(), "Rescued while open");
    assert.equal(sent.length, 0, "never auto-sent to already-open successor");
    await chat.getByTestId("late-send-notice-dismiss").click();
    assert.equal(await chat.getByTestId("late-send-notice").count(), 0);
  });
});
