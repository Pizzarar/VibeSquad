// Browser coverage for Conference second-pass chat cards (M1, M2, M3, L1-L4, L6):
// - explicit room: <id> card: real title/date, staged images notice, ignored seats/docs notice, send disables textarea, no resend after reload or in second pane
// - 409 while running: keeps text, refetches status -> flips to Running and disables Send
// - failed send (500): keeps text across reload
// - room: latest: ignores archived/other-squad/0-round rooms, shows title & date before Send, switcher works, pinned id survives newer room & reload
// - orphaned running round (relayActive: false): stops polling
// - 390px phone viewport layout check
// - standalone "Continue in chat" (?view=conference&room=...): prefills pointer without overwriting existing draft, exits to hub, opens folded chat, focuses textarea
import "./setup/hermetic.mjs";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { TEAMS_REGISTRY, browserSkipReason, ensureDist, findBrowser, resolvePlaywright, serveDist } from "../scripts/ui-overlap/env.mjs";

const LINEUP = [
  { provider: "claude", family: "claude", model: "claude-opus-a", label: "Model Alpha" },
  { provider: "codex", family: "openai", model: "codex-d", label: "Model Delta" },
];
const SEATS = LINEUP.map(s => ({ ...s, available: true, images: true }));
const RIFF = {
  id: "rn-riff", title: "Buddy", status: "idle", cwd: "/workspace/project", provider: "codex",
  labels: { team: "vibesquad", lane: "riffbot", role: "brainstorm" },
};
const OVERLORD = {
  id: "rn-overlord", title: "Overlord", status: "idle", cwd: "/workspace/project", provider: "claude",
  labels: { team: "vibesquad", lane: "riffbot", role: "lead" },
};

function makeRoom(id, title, overrides = {}) {
  return {
    id,
    squad: "vibesquad",
    title,
    archived: false,
    lineup: LINEUP,
    finalizer: 1,
    slate: `Outcome for ${title}`,
    slateFlagged: false,
    docs: [],
    pendingImages: [],
    createdAt: "2026-12-25T15:00:00.000Z",
    updatedAt: "2026-12-26T18:30:00.000Z",
    rounds: [
      {
        roundId: `${id}-r1`,
        ts: "2026-12-26T18:30:00.000Z",
        status: "done",
        owner: "First pass pitch",
        replies: [
          { seatIndex: 0, seat: LINEUP[0], status: "ok", text: "Alpha view.", usage: { inputTokens: 10, outputTokens: 10, costUsd: 0.001 } },
          { seatIndex: 1, seat: LINEUP[1], status: "ok", text: "Delta view.", usage: { inputTokens: 10, outputTokens: 10, costUsd: 0.001 } },
        ],
      },
    ],
    ...overrides,
  };
}

function summarize(room) {
  const { rounds, ...rest } = room;
  return {
    ...rest,
    roundCount: rounds.length,
    roundTimes: rounds.map(r => r.ts).filter(Boolean),
    status: rounds.at(-1)?.status,
  };
}

function timelineFor(text, seq = 2, ts = 1700000000001) {
  return toTimeline([
    { type: "input", owner: true, text: "do a second pass", seq: 1, ts: ts - 1 },
    { type: "output", text, seq, ts },
    { type: "turn_done", seq: seq + 1, ts: ts + 1 },
  ]);
}

let staticHost, browser;
before(async () => {
  process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
  const pw = resolvePlaywright({ npx: false });
  const exe = findBrowser();
  assert.ok(!browserSkipReason({ pw, exe }), browserSkipReason({ pw, exe }));
  await ensureDist();
  staticHost = await serveDist();
  browser = await pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"] });
});
after(async () => {
  await browser?.close();
  await staticHost?.close();
});

async function setupChatPage(context, { agents = [RIFF], entries, state, onPitch, initExtra = "", onGet }) {
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", err => errors.push(String(err)));
  await context.addInitScript(({ agents, initExtra }) => {
    localStorage.setItem("vs.skin", "final-mock");
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));
    if (initExtra) eval(initExtra);
    window.EventSource = class {
      constructor() {
        setTimeout(() => {
          this.onopen?.();
          this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents }) });
        }, 0);
      }
      close() {}
    };
  }, { agents, initExtra });
  await page.route("**/api/**", route => route.fulfill({
    json: new URL(route.request().url()).pathname === "/api/teams" ? TEAMS_REGISTRY : { ok: true },
  }));
  await page.route("**/__vibesquad/**", async route => {
    const req = route.request();
    const url = new URL(req.url());
    const pathname = url.pathname;
    if (pathname.endsWith("/health")) return route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, exposedIps: [] } });
    if (pathname.endsWith("/council/seats")) return route.fulfill({ json: { ok: true, seats: SEATS } });
    if (pathname.endsWith("/conference/rooms") && req.method() === "GET") {
      return route.fulfill({ json: { ok: true, rooms: state.rooms.map(summarize) } });
    }
    const roundMatch = /\/conference\/rooms\/([\w-]+)\/round$/.exec(pathname);
    if (roundMatch && req.method() === "POST") {
      const id = roundMatch[1];
      const body = req.postDataJSON();
      if (onPitch) return onPitch(route, id, body);
      const room = state.rooms.find(r => r.id === id);
      room.rounds.push({ roundId: `${id}-r${room.rounds.length + 1}`, ts: new Date().toISOString(), status: "done", owner: body.message, replies: [] });
      room.updatedAt = new Date().toISOString();
      state.pitches.push({ id, message: body.message });
      return route.fulfill({ status: 202, json: { ok: true, roundId: room.rounds.at(-1).roundId, room, round: room.rounds.at(-1) } });
    }
    const interruptMatch = /\/conference\/rooms\/([\w-]+)\/interrupt$/.exec(pathname);
    if (interruptMatch && req.method() === "POST") {
      const id = interruptMatch[1];
      const room = state.rooms.find(r => r.id === id);
      if (!room) return route.fulfill({ status: 404, json: { ok: false, error: "room not found" } });
      const latest = room.rounds.at(-1);
      if (latest && latest.status === "running") {
        latest.status = "interrupted";
        room.relayActive = false;
      }
      state.interrupts = [...(state.interrupts ?? []), { id, roundId: req.postDataJSON()?.roundId }];
      return route.fulfill({ json: { ok: true, changed: true, room } });
    }
    const roomMatch = /\/conference\/rooms\/([\w-]+)$/.exec(pathname);
    if (roomMatch && req.method() === "GET") {
      const id = roomMatch[1];
      const override = onGet?.(id, route);
      if (override) return override;
      const room = state.rooms.find(r => r.id === id);
      if (!room) return route.fulfill({ status: 404, json: { ok: false, error: "room not found" } });
      return route.fulfill({ json: { ok: true, room } });
    }
    const json = pathname.endsWith("/timeline") ? { entries, hasOlder: false }
      : pathname.endsWith("/runner/status") ? { enabled: true }
      : pathname.endsWith("/first-run/status") ? { ready: true, providers: [], git: { installed: true } }
      : pathname.endsWith("/decisions") ? { ok: true, items: [] }
      : pathname.endsWith("/log") ? []
      : { ok: true };
    return route.fulfill({ json });
  });
  return { page, errors };
}

test("second-pass card: images notice, ignored fields, send disables input, no resend after reload or in second pane", { timeout: 60_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const state = {
      rooms: [
        makeRoom("room-alpha", "Real Alpha Room", {
          pendingImages: [
            { id: "img-1", name: "a.png", mime: "image/png", bytes: 10 },
            { id: "img-2", name: "b.png", mime: "image/png", bytes: 10 },
          ],
        }),
      ],
      pitches: [],
    };
    const entries = timelineFor([
      "Ready for pass two.",
      "```vs:conference",
      "title: Agent Guess Title",
      "room: room-alpha",
      "seats: Alpha -> Beta",
      "docs: docs/ignored.md",
      "pitch: Follow up on the core loop.",
      "```",
    ].join("\n"));

    const pitchGate = Promise.withResolvers();
    let holdFirst = true;
    const { page, errors } = await setupChatPage(context, {
      entries,
      state,
      onPitch: async (route, id, body) => {
        state.pitches.push({ id, message: body.message });
        if (holdFirst) {
          holdFirst = false;
          await pitchGate.promise;
        }
        const room = state.rooms.find(r => r.id === id);
        room.pendingImages = [];
        room.rounds.push({ roundId: "r2", ts: new Date().toISOString(), status: "done", owner: body.message, replies: [] });
        return route.fulfill({ status: 202, json: { ok: true, roundId: "r2", room, round: room.rounds.at(-1) } });
      },
    });

    await page.goto(`${staticHost.baseUrl}/?team=vibesquad&agent=${RIFF.id}`, { waitUntil: "domcontentloaded" });
    const card = page.getByTestId("conference-launch");
    await card.locator("strong").getByText("Real Alpha Room", { exact: true }).waitFor();
    assert.match(await card.getByTestId("conference-launch-date").innerText(), /Dec 26.*1:30 PM EST/);
    assert.equal(await card.getByTestId("conference-launch-images").innerText(), "2 staged images go with this");
    assert.equal(await card.getByTestId("conference-launch-ignored").innerText(), "Existing room: ignoring seats and docs from this card.");

    const box = card.getByTestId("conference-launch-reply");
    assert.equal(await box.inputValue(), "Follow up on the core loop.");
    const sendBtn = card.getByRole("button", { name: "Send", exact: true });
    await sendBtn.click();

    // While sending: textarea and Send are disabled (L3).
    await page.waitForFunction(() => document.querySelector('[data-testid="conference-launch-reply"]')?.disabled === true);
    assert.equal(await card.getByRole("button", { name: "Sending…" }).isDisabled(), true);
    pitchGate.resolve();
    await card.getByText("Round 2 · Complete").waitFor();
    assert.equal(await box.inputValue(), "");
    assert.equal(await sendBtn.isDisabled(), true);
    assert.deepEqual(state.pitches, [{ id: "room-alpha", message: "Follow up on the core loop." }]);

    // Reload: fence pitch must NOT come back (M2).
    await page.reload({ waitUntil: "domcontentloaded" });
    await card.locator("strong").getByText("Real Alpha Room", { exact: true }).waitFor();
    assert.equal(await card.getByTestId("conference-launch-reply").inputValue(), "");
    assert.equal(await card.getByRole("button", { name: "Send", exact: true }).isDisabled(), true);

    // Second pane (new page in same browser context): fence pitch must NOT come back either (M2).
    const { page: pane2, errors: errors2 } = await setupChatPage(context, { entries, state });
    await pane2.goto(`${staticHost.baseUrl}/?team=vibesquad&agent=${RIFF.id}`, { waitUntil: "domcontentloaded" });
    const card2 = pane2.getByTestId("conference-launch");
    await card2.locator("strong").getByText("Real Alpha Room", { exact: true }).waitFor();
    assert.equal(await card2.getByTestId("conference-launch-reply").inputValue(), "");
    assert.equal(await card2.getByRole("button", { name: "Send", exact: true }).isDisabled(), true);

    assert.deepEqual(errors, []);
    assert.deepEqual(errors2, []);
  } finally {
    await context.close();
  }
});

test("second-pass card: 409 refreshes running status and keeps text; 500 keeps text across reload; orphaned round stops polling", { timeout: 60_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const state = { rooms: [makeRoom("room-beta", "Beta Room")], pitches: [] };
    const entries = timelineFor("```vs:conference\ntitle: Beta\nroom: room-beta\n```");
    let failMode = "409";
    let gets = 0;
    const { page, errors } = await setupChatPage(context, {
      entries,
      state,
      onGet: () => { gets++; },
      onPitch: async (route, id) => {
        const room = state.rooms.find(r => r.id === id);
        if (failMode === "409") {
          room.rounds.push({ roundId: "r2", ts: new Date().toISOString(), status: "running", owner: "From room", replies: [] });
          room.relayActive = false; // orphaned so L1 polling check stops after refetch
          return route.fulfill({ status: 409, json: { ok: false, error: "round in progress" } });
        }
        return route.fulfill({ status: 500, json: { ok: false, error: "boom" } });
      },
    });

    await page.goto(`${staticHost.baseUrl}/?team=vibesquad&agent=${RIFF.id}`, { waitUntil: "domcontentloaded" });
    const card = page.getByTestId("conference-launch");
    await card.locator("strong").getByText("Beta Room", { exact: true }).waitFor();
    const box = card.getByTestId("conference-launch-reply");
    await box.fill("My careful follow-up");
    await card.getByRole("button", { name: "Send", exact: true }).click();

    await card.getByTestId("conference-launch-send-error").waitFor();
    assert.match(await card.getByTestId("conference-launch-send-error").innerText(), /round in progress/i);
    assert.equal(await box.inputValue(), "My careful follow-up", "409 must keep typed text");
    // L2: status refetched after 409 shows orphaned running round.
    await card.getByText("Round 2 · Interrupted by restart").waitFor();
    // L1 (followup): Send is disabled while orphaned, with plain-words note and Mark interrupted action.
    assert.equal(await card.getByRole("button", { name: "Send", exact: true }).isDisabled(), true, "Send must be disabled on orphaned running round");
    assert.match(await card.getByTestId("conference-launch-orphaned-note").innerText(), /mark it interrupted/i);
    // L1: polling must stop when relayActive === false.
    const settledGets = gets;
    await page.waitForTimeout(2100);
    assert.equal(gets, settledGets, "card must not keep polling an orphaned running round");
    // Clicking Mark interrupted calls the owner-only endpoint, keeps the draft, and re-enables Send.
    await card.getByTestId("conference-launch-mark-interrupted").click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="conference-launch-mark-interrupted"]'));
    assert.deepEqual(state.interrupts, [{ id: "room-beta", roundId: "r2" }]);
    assert.equal(await card.getByTestId("conference-launch-reply").inputValue(), "My careful follow-up");
    assert.equal(await card.getByRole("button", { name: "Send", exact: true }).isDisabled(), false, "Send re-enables once round is marked interrupted");

    // Reset room to done, test 500 keeps text across reload.
    state.rooms[0].rounds.pop();
    delete state.rooms[0].relayActive;
    failMode = "500";
    await page.reload({ waitUntil: "domcontentloaded" });
    await card.locator("strong").getByText("Beta Room", { exact: true }).waitFor();
    assert.equal(await card.getByTestId("conference-launch-reply").inputValue(), "My careful follow-up", "draft persists across reload");
    await card.getByRole("button", { name: "Send", exact: true }).click();
    await card.getByTestId("conference-launch-send-error").waitFor();
    assert.match(await card.getByTestId("conference-launch-send-error").innerText(), /boom/i);
    assert.equal(await card.getByTestId("conference-launch-reply").inputValue(), "My careful follow-up", "500 must keep typed text");
    await page.reload({ waitUntil: "domcontentloaded" });
    await card.locator("strong").getByText("Beta Room", { exact: true }).waitFor();
    assert.equal(await card.getByTestId("conference-launch-reply").inputValue(), "My careful follow-up", "failed send keeps draft after reload");

    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("second-pass card: room: latest resolves, shows title/date before Send, switches, stays pinned across newer room & reload, fits 390px", { timeout: 60_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    const state = {
      rooms: [
        makeRoom("room-older", "Older Discussion", { updatedAt: "2026-12-24T17:00:00.000Z" }),
        makeRoom("room-latest", "Latest Real Room", { updatedAt: "2026-12-26T18:30:00.000Z" }),
        makeRoom("room-arch", "Archived Room", { archived: true, updatedAt: "2026-12-26T19:00:00.000Z" }),
        makeRoom("room-other", "Other Squad Room", { squad: "other", updatedAt: "2026-12-26T19:00:00.000Z" }),
        makeRoom("room-empty", "Zero Round Room", { rounds: [], updatedAt: "2026-12-26T19:00:00.000Z" }),
      ],
      pitches: [],
    };
    const entries = timelineFor("```vs:conference\ntitle: Placeholder\nroom: latest\npitch: Second pass please\n```");
    const { page, errors } = await setupChatPage(context, { entries, state });

    await page.goto(`${staticHost.baseUrl}/?team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-more").click();
    await page.getByTestId("phone-open-riffbot-btn").click();
    const card = page.getByTestId("conference-launch");
    await card.locator("strong").getByText("Latest Real Room", { exact: true }).waitFor();
    assert.match(await card.getByTestId("conference-launch-date").innerText(), /Dec 26.*1:30 PM EST/);

    // 390px layout check: no horizontal overflow and touch targets >= 44px.
    const metrics = await card.evaluate(el => ({
      cardRight: el.getBoundingClientRect().right,
      viewport: window.innerWidth,
      overflowX: el.scrollWidth > el.clientWidth + 1,
      sendHeight: [...el.querySelectorAll("button.btn")].find(b => b.textContent?.trim() === "Send")?.getBoundingClientRect().height ?? 0,
      selectHeight: el.querySelector("select")?.getBoundingClientRect().height ?? 0,
    }));
    assert.equal(metrics.overflowX, false, "card must not overflow horizontally at 390px");
    assert.ok(metrics.cardRight <= metrics.viewport + 1, "card right edge fits inside 390px viewport");
    assert.ok(metrics.sendHeight >= 44, "Send button must be at least 44px tall at 390px");
    assert.ok(metrics.selectHeight >= 44, "room switcher must be at least 44px tall at 390px");

    // Switcher only includes valid rooms from this squad with >=1 round.
    const select = card.getByTestId("conference-launch-room-select");
    const optionValues = await select.locator("option").evaluateAll(opts => opts.map(o => o.value));
    assert.deepEqual(optionValues, ["room-latest", "room-older"]);
    await select.selectOption("room-older");
    await card.locator("strong").getByText("Older Discussion", { exact: true }).waitFor();

    // A newer room arrives later; reload must keep the owner's pinned choice (room-older).
    state.rooms.push(makeRoom("room-newer", "Brand New Room", { updatedAt: "2026-12-26T20:00:00.000Z" }));
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-more").click();
    await page.getByTestId("phone-open-riffbot-btn").click();
    await card.locator("strong").getByText("Older Discussion", { exact: true }).waitFor();
    assert.equal(await card.getByTestId("conference-launch-room-select").inputValue(), "room-older");
    // Sending goes to room-older, never room-newer.
    await card.getByRole("button", { name: "Send", exact: true }).click();
    await card.getByText("Round 2 · Complete").waitFor();
    assert.deepEqual(state.pitches, [{ id: "room-older", message: "Second pass please" }]);

    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("standalone Continue in chat prefills Overlord draft without overwriting, exits to hub, and focuses textarea (wide and narrow)", { timeout: 60_000 }, async () => {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 900, height: 800 }]) {
    const context = await browser.newContext({ viewport });
    try {
      const state = {
        rooms: [makeRoom("room-solo", "Solo Review")],
        pitches: [],
      };
      const { page, errors } = await setupChatPage(context, {
        agents: [OVERLORD, RIFF],
        entries: [],
        state,
        // Seed an existing Overlord draft before opening standalone Conference.
        initExtra: `
          localStorage.setItem("vs.draft:rn-overlord:draft", "My existing thought");
        `,
      });

      await page.goto(`${staticHost.baseUrl}/?team=vibesquad&view=conference&room=room-solo`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("conf-continue-chat").waitFor();
      await page.getByTestId("conf-continue-chat").click();

      const box = page.locator("#shell-v2-overlord-chat .composer textarea");
      await box.waitFor({ timeout: 10_000 });
      const draft = await box.inputValue();
      assert.match(draft, /^My existing thought\nConference: Solo Review\nroom: room-solo\n$/);
      await page.waitForFunction(() => document.activeElement === document.querySelector("#shell-v2-overlord-chat .composer textarea"), { timeout: 5_000 });
      assert.equal(state.pitches.length, 0, "Continue in chat must never send");
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
});

test("M1: room: latest resolves from latest round start at or before message time, stable after later activity on another device", { timeout: 60_000 }, async () => {
  const roomA = makeRoom("room-a", "Room A Monday", {
    createdAt: "2026-12-21T15:00:00.000Z", // Monday
    updatedAt: "2026-12-23T18:05:00.000Z",
    rounds: [
      { roundId: "a-r1", ts: "2026-12-21T16:00:00.000Z", status: "done", owner: "Mon", replies: [] },
      { roundId: "a-r2", ts: "2026-12-23T18:00:00.000Z", status: "done", owner: "Wed pass", replies: [] },
    ],
  });
  const roomC = makeRoom("room-c", "Room C Tuesday", {
    createdAt: "2026-12-22T15:00:00.000Z", // Tuesday
    updatedAt: "2026-12-22T16:05:00.000Z",
    rounds: [
      { roundId: "c-r1", ts: "2026-12-22T16:00:00.000Z", status: "done", owner: "Tue", replies: [] },
    ],
  });
  const state = { rooms: [roomA, roomC], pitches: [] };
  const msgWed = Date.parse("2026-12-23T19:00:00.000Z");
  const entries = timelineFor("```vs:conference\ntitle: Wednesday card\nroom: latest\npitch: Check room A\n```", 2, msgWed);

  // Desktop opens Wednesday's message -> must pick room A (latest pass Wed > Tue).
  const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  // Second device (fresh phone context with empty localStorage) opens after a later pass in C.
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    const d = await setupChatPage(desktop, { entries, state });
    await d.page.goto(`${staticHost.baseUrl}/?team=vibesquad&agent=${RIFF.id}`, { waitUntil: "domcontentloaded" });
    const cardD = d.page.getByTestId("conference-launch");
    await cardD.locator("strong").getByText("Room A Monday", { exact: true }).waitFor();
    assert.equal(await cardD.getByTestId("conference-launch-room-select").inputValue(), "room-a");

    // Later pass in room C on Thursday moves C's updatedAt forward.
    roomC.rounds.push({ roundId: "c-r2", ts: "2026-12-24T15:00:00.000Z", status: "done", owner: "Thu pass", replies: [] });
    roomC.updatedAt = "2026-12-24T15:05:00.000Z";

    const p = await setupChatPage(phone, { entries, state });
    await p.page.goto(`${staticHost.baseUrl}/?team=vibesquad`, { waitUntil: "domcontentloaded" });
    await p.page.getByTestId("phone-more").click();
    await p.page.getByTestId("phone-open-riffbot-btn").click();
    const cardP = p.page.getByTestId("conference-launch");
    await cardP.locator("strong").getByText("Room A Monday", { exact: true }).waitFor();
    assert.equal(await cardP.getByTestId("conference-launch-room-select").inputValue(), "room-a");

    assert.deepEqual(d.errors, []);
    assert.deepEqual(p.errors, []);
  } finally {
    await desktop.close();
    await phone.close();
  }
});

test("L1: polling continues slowly every 10s after quick retries fail and recovers without pressing Retry", { timeout: 60_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const runningRoom = makeRoom("room-slow-retry", "Restarting Room", {
      relayActive: true,
      rounds: [
        {
          roundId: "r1",
          ts: "2026-12-26T18:30:00.000Z",
          status: "running",
          owner: "Live pitch",
          replies: [],
        },
      ],
    });
    const state = { rooms: [runningRoom], pitches: [] };
    const entries = timelineFor("```vs:conference\ntitle: Slow retry\nroom: room-slow-retry\npitch: Follow up\n```");
    let getCount = 0;
    const { page, errors } = await setupChatPage(context, {
      entries,
      state,
      onGet: (_id, route) => {
        getCount += 1;
        // Fail 6 polls in a row (5 quick backoff retries + 1 slow 10s retry), then recover on GET #8.
        if (getCount >= 2 && getCount <= 7) {
          return route.fulfill({ status: 503, json: { ok: false, error: "server restarting" } });
        }
        if (getCount >= 8) {
          runningRoom.rounds[0].status = "done";
          runningRoom.relayActive = false;
        }
        return undefined;
      },
    });
    await page.clock.install({ time: Date.now() });
    await page.goto(`${staticHost.baseUrl}/?team=vibesquad&agent=${RIFF.id}`, { waitUntil: "domcontentloaded" });
    const card = page.getByTestId("conference-launch");
    await card.getByText("Round 1 · Running (0/2 answered)").waitFor();
    assert.equal(getCount, 1);

    // Step through each retry delay (1.5s, 1.5s, 3s, 4.5s, 6s, 7.5s, 10s) and verify single timer + recovery.
    const steps = [1500, 1500, 3000, 4500, 6000, 7500, 10_000];
    for (let i = 0; i < steps.length; i += 1) {
      const expected = i + 2;
      const done = page.waitForResponse(res => res.request().method() === "GET" && res.url().endsWith("/rooms/room-slow-retry"));
      await page.clock.fastForward(steps[i]);
      await done;
      assert.equal(getCount, expected, `expected exactly GET #${expected} after ${steps[i]}ms`);
      if (expected <= 7) {
        await card.getByRole("alert").getByText(/server restarting/i).waitFor();
      }
    }
    await card.getByText("Round 1 · Complete").waitFor();
    assert.equal(await card.getByRole("alert").count(), 0, "error must clear after slow-retry recovery");
    // Once finished, advancing time must not poll again.
    await page.clock.fastForward(20_000);
    assert.equal(getCount, 8);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("L2: polling continues through a brief status-check failure and clears the error on recovery", { timeout: 60_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const runningRoom = makeRoom("room-poll", "Polling Room", {
      relayActive: true,
      rounds: [
        {
          roundId: "r1",
          ts: "2026-12-26T18:30:00.000Z",
          status: "running",
          owner: "Live pitch",
          replies: [
            { seatIndex: 0, seat: LINEUP[0], status: "ok", text: "Alpha.", usage: { inputTokens: 5, outputTokens: 5, costUsd: 0.001 } },
          ],
        },
      ],
    });
    const state = { rooms: [runningRoom], pitches: [] };
    const entries = timelineFor("```vs:conference\ntitle: Poll\nroom: room-poll\npitch: Follow up\n```");
    let getCount = 0;
    const { page, errors } = await setupChatPage(context, {
      entries,
      state,
      onGet: (_id, route) => {
        getCount += 1;
        if (getCount === 2) {
          return route.fulfill({ status: 500, json: { ok: false, error: "temporary blip" } });
        }
        if (getCount >= 3) {
          runningRoom.rounds[0].status = "done";
          runningRoom.relayActive = false;
        }
        return undefined;
      },
    });

    await page.goto(`${staticHost.baseUrl}/?team=vibesquad&agent=${RIFF.id}`, { waitUntil: "domcontentloaded" });
    const card = page.getByTestId("conference-launch");
    await card.getByText("Round 1 · Running (1/2 answered)").waitFor();
    // Poll 2 fails -> error shown.
    await card.getByRole("alert").getByText(/temporary blip/i).waitFor();
    // Without clicking Retry, poll 3 recovers, clears error, updates status, and enables Send.
    await card.getByText("Round 1 · Complete").waitFor({ timeout: 6_000 });
    assert.equal(await card.getByRole("alert").count(), 0, "error must clear after recovery");
    assert.equal(await card.getByRole("button", { name: "Send", exact: true }).isDisabled(), false);
    assert.ok(getCount >= 3, `expected >= 3 GETs, got ${getCount}`);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("L4: slim row appears when docked chat mounts late and Write here can collapse back", { timeout: 60_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const state = { rooms: [makeRoom("room-slim", "Slim Row Room")], pitches: [] };
    const { page, errors } = await setupChatPage(context, {
      agents: [RIFF],
      entries: [],
      state,
    });
    await page.goto(`${staticHost.baseUrl}/?team=vibesquad&view=conference&room=room-slim`, { waitUntil: "domcontentloaded" });
    // No docked chat and no Overlord yet -> full composer shows initially.
    await page.getByTestId("conf-pitch-form").waitFor();
    assert.equal(await page.getByTestId("conf-mock-chat-row").count(), 0);

    // Mount docked chat AFTER the room page -> slim row must appear automatically.
    await page.evaluate(() => {
      const panel = document.createElement("div");
      panel.id = "shell-v2-overlord-chat";
      const target = document.createElement("div");
      target.setAttribute("data-target-id", "rn-late");
      panel.appendChild(target);
      document.body.appendChild(panel);
    });
    await page.getByTestId("conf-mock-chat-row").waitFor();
    assert.equal(await page.getByTestId("conf-pitch-form").count(), 0);

    // Write here expands composer; Back to chat row collapses back to slim row.
    await page.getByTestId("conf-write-here").click();
    await page.getByTestId("conf-pitch-form").waitFor();
    await page.getByTestId("conf-collapse-composer").click();
    await page.getByTestId("conf-mock-chat-row").waitFor();
    assert.equal(await page.getByTestId("conf-pitch-form").count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});
