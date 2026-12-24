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
