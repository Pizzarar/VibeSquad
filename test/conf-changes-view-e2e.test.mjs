import "./setup/hermetic.mjs";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConferenceRoom } from "../server/conference-room.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { getLocalToken } from "../server/auth.mjs";
import { TEAMS_REGISTRY, browserSkipReason, closeServer, ensureDist, findBrowser, resolvePlaywright, serveDist } from "../scripts/ui-overlap/env.mjs";

const ROOM_ID = "314b5405-b9fd-4179-9106-3c6303a7a6cc";
const ROUND_ID = "round-story-1";
const XSS_PAYLOAD = `<script>window.__xss=1</script><img src=x onerror="window.__xss=2">`;

const LINEUP = [
  { provider: "claude", model: "claude-sonnet-5-5", family: "claude", label: "Claude Sonnet" },
  { provider: "codex", model: "gpt-6.2-sol", family: "openai", label: "Sol" },
  { provider: "grok", model: "grok-sub/grok-4.7", family: "grok", label: "Grok" },
];

const SEATS = LINEUP.map(s => ({ ...s, available: true }));

function makeRoom() {
  return {
    id: ROOM_ID,
    squad: "vibesquad",
    title: "Story Redux",
    lineup: LINEUP,
    finalizer: 0,
    slate: "# Story Redux\nStatus: open\n\n## Where the models agree\n- Camp opens on night one.\n\n## Where the models disagree\n- Ten floors vs four larger maps.",
    slateFlagged: false,
    archived: false,
    createdAt: "2026-12-26T22:00:00.000Z",
    updatedAt: "2026-12-26T22:10:00.000Z",
    docs: [],
    pendingImages: [],
    rounds: [
      {
        roundId: ROUND_ID,
        ts: "2026-12-26T22:00:00.000Z",
        owner: "How should Story Redux change the hideout, camp and bunker?",
        status: "done",
        replies: LINEUP.map((seat, seatIndex) => ({
          seatIndex,
          seat,
          status: "ok",
          text: `${seat.label} reply on Story Redux.`,
          usage: { inputTokens: 120, outputTokens: 240, costUsd: 0.02 },
        })),
        slateAfter: "# Story Redux\nCamp opens on night one.",
        slateParseOk: true,
      },
    ],
  };
}

function makeModelChanges(marks = { cards: {}, questions: {} }) {
  return {
    roundId: ROUND_ID,
    generatedAt: "2026-12-26T22:12:00.000Z",
    source: "model",
    cards: [
      {
        id: "card-camp",
        section: "Home",
        title: "Camp opens on night one",
        today: "First woodland camp build requires Bushmastery 10.",
        change: "Camp opens on the first night to keep patrols back.",
        why: "Gives outdoor survival purpose from day one.",
        size: "M",
        fingerprint: "fp-card-camp",
        modelsFor: ["Claude Sonnet", "Sol"],
        picture: { kind: "swap", before: "Bushmastery 10 gate", after: "Night 1 camp" },
      },
      {
        id: "card-phone",
        section: "Home",
        title: "Wall phone wakes the Custodian",
        today: "",
        change: "Starting the generator wakes an engineer beneath the hideout.",
        why: "Anchors the bunker arc to the hideout.",
        size: "S",
        modelsFor: ["Claude Sonnet", "Sol", "Grok"],
        picture: { kind: "steps", items: ["Start generator", "Wall phone rings", "Meet Custodian"] },
      },
      {
        id: "card-floors",
        section: "Bunker",
        title: "Ten floors vs four maps",
        today: "Ten underground floors with four distinct settings.",
        change: "Either keep ten compact floors or merge into four large maps.",
        why: "Pacing and replay variety depend on floor structure.",
        size: "L",
        modelsFor: ["Claude Sonnet"],
        modelsAgainst: ["Grok"],
        split: true,
        picture: {
          kind: "split",
          leftLabel: "Ten floors",
          leftText: "Fast checkpoints, steady descent",
          rightLabel: "Four large maps",
          rightText: "Bigger exploration per area",
        },
      },
      {
        id: "card-crossing",
        section: "Ending",
        title: `Crossing control ${XSS_PAYLOAD}`,
        today: "No dispute over escape route control.",
        change: `Factions compete for route control. ${XSS_PAYLOAD}`,
        why: `Drives post-game loop. ${XSS_PAYLOAD}`,
        size: "L",
        modelsFor: ["Sol", "Grok"],
        picture: { kind: "map", nodes: ["Hideout", "Camp", "Tunnel", "Crossing"] },
      },
    ],
    questions: [
      {
        id: "q-floors",
        prompt: "Keep ten floors or combine into four larger maps?",
        choices: ["Ten floors", "Four larger maps"],
        cardId: "card-floors",
      },
      {
        id: "q-hunter",
        prompt: "Where does the Hunter live?",
        choices: ["At camp", "Trader screen"],
      },
    ],
    marks,
  };
}

function makeFallbackChanges(marks = { cards: {}, questions: {} }) {
  return {
    roundId: ROUND_ID,
    generatedAt: "2026-12-26T22:11:00.000Z",
    source: "fallback",
    error: "Summarizer timed out",
    cards: [
      {
        id: "slate-1",
        section: "Outcome",
        title: "Camp opens on night one.",
        change: "Camp opens on night one without waiting for Bushmastery 10.",
        modelsFor: ["Claude Sonnet"],
      },
    ],
    questions: [],
    marks,
  };
}

function applyServerPatch(marks, patch) {
  const next = {
    cards: { ...marks.cards },
    questions: { ...marks.questions },
    ...(marks.roomNote ? { roomNote: marks.roomNote } : {}),
  };
  if (patch.cardId !== undefined) {
    const cur = { ...(next.cards[patch.cardId] ?? {}) };
    if ("mark" in patch) {
      if (patch.mark) cur.mark = patch.mark;
      else delete cur.mark;
    }
    if ("note" in patch) {
      if (patch.note) cur.note = patch.note;
      else delete cur.note;
    }
    if (cur.mark || cur.note) next.cards[patch.cardId] = cur;
    else delete next.cards[patch.cardId];
  }
  if (patch.questionId !== undefined) {
    const cur = { ...(next.questions[patch.questionId] ?? {}) };
    if ("choice" in patch) {
      if (patch.choice) cur.choice = patch.choice;
      else delete cur.choice;
    }
    if ("answer" in patch) {
      if (patch.answer) cur.answer = patch.answer;
      else delete cur.answer;
    }
    if (cur.choice || cur.answer) next.questions[patch.questionId] = cur;
    else delete next.questions[patch.questionId];
  }
  if ("roomNote" in patch) {
    if (patch.roomNote) next.roomNote = patch.roomNote;
    else delete next.roomNote;
  }
  next.updatedAt = new Date().toISOString();
  return next;
}

async function setupRoutes(page, state) {
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/teams") return route.fulfill({ json: TEAMS_REGISTRY });
    return route.fulfill({ json: { ok: true } });
  });

  await page.route("**/__vibesquad/**", async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();

    if (path === "/__vibesquad/council/seats") {
      return route.fulfill({ json: { ok: true, seats: SEATS } });
    }
    if (path === "/__vibesquad/conference/rooms" && method === "GET") {
      const { rounds, ...rest } = state.room;
      return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
    }
    if (path === `/__vibesquad/conference/rooms/${ROOM_ID}` && method === "GET") {
      return route.fulfill({ json: { ok: true, room: state.room } });
    }
    if (path === `/__vibesquad/conference/rooms/${ROOM_ID}` && method === "PATCH") {
      const body = JSON.parse(req.postData() || "{}");
      state.room = { ...state.room, ...body };
      return route.fulfill({ json: { ok: true, room: state.room } });
    }
    if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes` && method === "GET") {
      state.getCalls += 1;
      const changes = state.mode === "fallback"
        ? makeFallbackChanges(state.marks)
        : makeModelChanges(state.marks);
      const needsGenerate = state.needsGenerateOnce;
      if (state.needsGenerateOnce) state.needsGenerateOnce = false;
      return route.fulfill({ json: { ok: true, changes, needsGenerate } });
    }
    if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/generate` && method === "POST") {
      state.generateCalls += 1;
      if (state.generateDelayMs) await new Promise(r => setTimeout(r, state.generateDelayMs));
      state.mode = "model";
      return route.fulfill({ json: { ok: true, changes: makeModelChanges(state.marks) } });
    }
    if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && method === "PATCH") {
      const body = JSON.parse(req.postData() || "{}");
      state.patchBodies.push(body);
      state.marks = applyServerPatch(state.marks, body);
      return route.fulfill({ json: { ok: true, marks: state.marks } });
    }
    if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/graduate` && method === "POST") {
      const raw = req.postData();
      state.graduateBodies.push(raw ? JSON.parse(raw) : null);
      return route.fulfill({ json: { ok: true, agentId: "riffbot", roomId: ROOM_ID, message: "Sent to RiffBot" } });
    }
    if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/round` && method === "POST") {
      state.roundCalls += 1;
      return route.fulfill({ status: 500, json: { ok: false, error: "Unexpected auto-send!" } });
    }
    return route.fulfill({ json: { ok: true } });
  });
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

test("desktop 1280×800: view switch, persistence, filters, safe pictures, XSS defense, marks, notes", { timeout: 90_000 }, async () => {
  const state = {
    room: makeRoom(),
    mode: "model",
    needsGenerateOnce: false,
    generateDelayMs: 0,
    marks: { cards: {}, questions: {} },
    getCalls: 0,
    generateCalls: 0,
    patchBodies: [],
    graduateBodies: [],
    roundCalls: 0,
  };
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await context.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "light" }));
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", err => errors.push(String(err)));
    await setupRoutes(page, state);

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("conf-view-switch").waitFor();

    // Default view is classic Room (unchanged)
    assert.equal(await page.getByTestId("conf-view-room").getAttribute("aria-pressed"), "true");
    assert.equal(await page.getByTestId("conf-view-changes").getAttribute("aria-pressed"), "false");
    assert.equal(await page.getByTestId("conf-changes-view").count(), 0);
    assert.equal(await page.getByTestId("conf-lineup").count(), 1);

    // Switch to "What's changing" and verify persistence in localStorage + across reload
    await page.getByTestId("conf-view-changes").click();
    await page.getByTestId("conf-changes-view").waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem("vs.conf.viewMode")), "changes");

    const cards = page.getByTestId("conf-change-card");
    await cards.nth(3).waitFor();
    assert.equal(await cards.count(), 4);

    // Verify all picture kinds render safely
    for (const kind of ["swap", "steps", "split", "map"]) {
      assert.equal(await page.locator(`[data-pic-kind="${kind}"]`).count(), 1, `missing picture kind ${kind}`);
    }

    // Verify blank Today collapses Today box and shows compact caption
    const phoneCard = page.locator('[data-card-id="card-phone"]');
    assert.equal(await phoneCard.locator(".cc-compare.is-no-today").count(), 1);
    assert.equal(await phoneCard.locator(".cc-compare-cell").count(), 1);
    assert.match(await phoneCard.textContent(), /Today:\s*not stated/i);

    // Slice 1A: Build it & Another round are deferred to Slice 2; show clean read-only counts + subtle Room hint.
    assert.equal(await page.getByTestId("conf-changes-build-it").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-another-round").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-build-hint").count(), 0);
    assert.match(await page.getByTestId("conf-changes-summary").textContent(), /0 Keep.*0 Talk.*0 Cut/);
    assert.match(await page.getByTestId("conf-changes-room-hint").textContent(), /Switch to Room/i);

    // Verify Split badge and friendly modelsFor / modelsAgainst
    const floorsCard = page.locator('[data-card-id="card-floors"]');
    assert.equal(await floorsCard.getByTestId("conf-change-split-badge").count(), 1);
    const floorsText = await floorsCard.textContent();
    assert.match(floorsText, /Sonnet/);
    assert.doesNotMatch(floorsText, /Claude Sonnet/);
    assert.match(floorsText, /Grok/);

    // Verify hostile model text is rendered strictly as text with zero XSS execution
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    const crossingCard = page.locator('[data-card-id="card-crossing"]');
    assert.match(await crossingCard.textContent(), /<script>window\.__xss=1<\/script>/);
    assert.equal(await crossingCard.locator("script, img[src='x']").count(), 0);

    // Section filter pills (All, Home, Bunker, Ending, Splits)
    const filters = page.getByTestId("conf-changes-filters");
    await filters.getByRole("button", { name: /^Splits/ }).click();
    assert.equal(await cards.count(), 1);
    assert.equal(await cards.first().getAttribute("data-card-id"), "card-floors");
    await filters.getByRole("button", { name: /^Home/ }).click();
    assert.equal(await cards.count(), 2);
    await filters.getByRole("button", { name: /^All/ }).click();
    assert.equal(await cards.count(), 4);

    // Marks: Keep, Talk, Cut (including toggle off on second click)
    const campCard = page.locator('[data-card-id="card-camp"]');
    await campCard.getByTestId("conf-mark-cut").click();
    assert.equal(await campCard.getByTestId("conf-mark-cut").getAttribute("aria-pressed"), "true");
    await campCard.getByTestId("conf-mark-cut").click();
    assert.equal(await campCard.getByTestId("conf-mark-cut").getAttribute("aria-pressed"), "false");
    await campCard.getByTestId("conf-mark-keep").click();
    await campCard.getByTestId("conf-card-note").fill("Ship this first.");
    await campCard.getByTestId("conf-card-note").blur();

    await floorsCard.getByTestId("conf-mark-talk").click();
    await floorsCard.getByTestId("conf-card-note").fill("Compare map traversal time.");
    await floorsCard.getByTestId("conf-card-note").blur();

    await crossingCard.getByTestId("conf-mark-cut").click();

    // Open question choice + free-text answer
    const qFloors = page.locator('[data-question-id="q-floors"]');
    await qFloors.getByRole("button", { name: "Ten floors" }).click();
    await qFloors.getByTestId("conf-question-answer").fill("With shortcuts unlocked.");
    await qFloors.getByTestId("conf-question-answer").blur();

    // Conference note
    await page.getByTestId("conf-changes-room-note").fill("Keep scope tight for Slice 1.");
    await page.getByTestId("conf-changes-room-note").blur();

    // Wait for PATCHes to settle
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");

    // Reload: view mode stays "changes" and all marks/notes/answers reload from server mock
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("conf-changes-view").waitFor();
    assert.equal(await page.getByTestId("conf-view-changes").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator('[data-card-id="card-camp"]').getByTestId("conf-mark-keep").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note").inputValue(), "Ship this first.");
    assert.equal(await page.locator('[data-card-id="card-floors"]').getByTestId("conf-mark-talk").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator('[data-card-id="card-crossing"]').getByTestId("conf-mark-cut").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator('[data-question-id="q-floors"]').getByRole("button", { name: "Ten floors" }).getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator('[data-question-id="q-floors"]').getByTestId("conf-question-answer").inputValue(), "With shortcuts unlocked.");
    assert.equal(await page.getByTestId("conf-changes-room-note").inputValue(), "Keep scope tight for Slice 1.");

    // Verify summary counts updated cleanly after reload, and classic Room controls remain available.
    assert.match(await page.getByTestId("conf-changes-summary").textContent(), /1 Keep.*1 Talk.*1 Cut/);
    assert.equal(state.roundCalls, 0);
    assert.equal(state.graduateBodies.length, 0);

    // Verify zero console page errors and zero horizontal overflow on desktop
    assert.deepEqual(errors, []);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `unexpected desktop overflow: ${overflow}px`);
  } finally {
    await context.close();
  }
});

test("fallback state, needsGenerate background upgrade, and Retry button", { timeout: 60_000 }, async () => {
  const state = {
    room: makeRoom(),
    mode: "fallback",
    needsGenerateOnce: true,
    generateDelayMs: 250,
    marks: { cards: {}, questions: {} },
    getCalls: 0,
    generateCalls: 0,
    patchBodies: [],
    graduateBodies: [],
    roundCalls: 0,
  };
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await context.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    await setupRoutes(page, state);

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });

    // Immediately displays honest read-only plain cards + "Making cards" indicator (no marks/notes/question answers/room note)
    await page.getByTestId("conf-changes-fallback").waitFor();
    const fbCard = page.getByTestId("conf-change-card").first();
    assert.equal(await page.getByTestId("conf-change-card").count(), 1);
    assert.equal(await fbCard.locator(".cc-compare").count(), 0, "fallback must not show Today/Change boxes");
    assert.equal(await fbCard.locator(".cc-size").count(), 0, "fallback must not show guessed size badge");
    assert.equal(await fbCard.locator(".cc-why").count(), 0, "fallback must not show generic Why line");
    assert.equal(await fbCard.locator(".cc-pic").count(), 0, "fallback must not show fake picture boxes");
    const fbText = await fbCard.textContent();
    assert.doesNotMatch(fbText, /from the room slate/i);
    assert.doesNotMatch(fbText, /\bseats?\s*\d/i);
    assert.equal(await fbCard.getByTestId("conf-mark-keep").count(), 0, "read-only while generating");
    assert.equal(await fbCard.getByTestId("conf-mark-talk").count(), 0, "read-only while generating");
    assert.equal(await fbCard.getByTestId("conf-mark-cut").count(), 0, "read-only while generating");
    assert.equal(await fbCard.getByTestId("conf-card-note").count(), 0, "read-only while generating");
    assert.equal(await page.getByTestId("conf-question-answer").count(), 0, "question answers hidden while generating");
    assert.equal(await page.getByTestId("conf-changes-room-note").count(), 0, "room note hidden while generating");
    assert.equal(await page.getByTestId("conf-changes-build-it").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-another-round").count(), 0);
    assert.match(await page.getByTestId("conf-changes-updating").textContent(), /Making cards/i);

    // Background generate completes and opens marking on final cards
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-change-card"]').length === 4);
    assert.equal(state.generateCalls, 1);
    assert.equal(await page.getByTestId("conf-changes-fallback").count(), 0);
    assert.equal(await page.locator('[data-card-id="card-camp"]').getByTestId("conf-mark-keep").isEnabled(), true);
  } finally {
    await context.close();
  }

  // Test explicit Retry on persistent fallback
  const state2 = {
    room: makeRoom(),
    mode: "fallback",
    needsGenerateOnce: false,
    generateDelayMs: 0,
    marks: { cards: {}, questions: {} },
    getCalls: 0,
    generateCalls: 0,
    patchBodies: [],
    graduateBodies: [],
    roundCalls: 0,
  };
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx2.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx2.newPage();
    page.setDefaultTimeout(8000);
    await setupRoutes(page, state2);
    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("conf-changes-fallback").waitFor();
    assert.equal(state2.generateCalls, 0);
    await page.getByTestId("conf-changes-retry").click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-change-card"]').length === 4);
    assert.equal(state2.generateCalls, 1);
  } finally {
    await ctx2.close();
  }
});

test("phone 390×844: single card pager, 44px touch targets, zero horizontal overflow", { timeout: 60_000 }, async () => {
  const state = {
    room: makeRoom(),
    mode: "model",
    needsGenerateOnce: false,
    generateDelayMs: 0,
    marks: { cards: {}, questions: {} },
    getCalls: 0,
    generateCalls: 0,
    patchBodies: [],
    graduateBodies: [],
    roundCalls: 0,
  };
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    await context.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "light" }));
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    await setupRoutes(page, state);

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("conf-changes-pager").waitFor();

    // Exactly one card visible at a time
    assert.equal(await page.getByTestId("conf-change-card").count(), 1);
    assert.equal(await page.getByTestId("conf-changes-counter").textContent(), "1 / 4");
    assert.equal(await page.getByTestId("conf-changes-prev").isDisabled(), true);

    // Card 1 and its Keep/Talk/Cut buttons must be completely visible above the fold at 390×844 without scrolling
    for (const selector of [
      '[data-testid="conf-mark-keep"]',
      '[data-testid="conf-mark-talk"]',
      '[data-testid="conf-mark-cut"]',
    ]) {
      const box = await page.locator(selector).first().boundingBox();
      assert.ok(box && box.y >= 0 && box.y + box.height <= 844, `Card 1 ${selector} must fit above fold (got y=${box?.y}, bottom=${box ? box.y + box.height : "null"})`);
    }

    await page.getByTestId("conf-changes-next").click();
    assert.equal(await page.getByTestId("conf-change-card").count(), 1);
    assert.equal(await page.getByTestId("conf-changes-counter").textContent(), "2 / 4");
    assert.equal(await page.getByTestId("conf-changes-prev").isDisabled(), false);

    // Check 44px min touch targets on pager & marks & view switch
    for (const selector of [
      '[data-testid="conf-changes-prev"]',
      '[data-testid="conf-changes-next"]',
      '[data-testid="conf-mark-keep"]',
      '[data-testid="conf-view-changes"]',
    ]) {
      const box = await page.locator(selector).first().boundingBox();
      assert.ok(box && box.height >= 44, `${selector} height ${box?.height}px < 44px`);
    }

    // Zero horizontal overflow
    const overflow = await page.evaluate(() => {
      const view = document.querySelector('[data-testid="conf-changes-view"]');
      return Math.max(
        document.documentElement.scrollWidth - document.documentElement.clientWidth,
        view ? view.scrollWidth - view.clientWidth : 0,
      );
    });
    assert.ok(overflow <= 1, `phone horizontal overflow: ${overflow}px`);
  } finally {
    await context.close();
  }
});

test("real server end-to-end: fallback -> generate, save/clear marks, reload from disk, classic Room graduate untouched", { timeout: 90_000 }, async () => {
  const baseHome = mkdtempSync(join(tmpdir(), "conf-changes-real-e2e-"));
  const rootDir = mkdtempSync(join(tmpdir(), "conf-changes-real-root-"));
  const teams = [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", name: "Hub", isHub: true }] }];
  const riffBot = { id: "rn-vs-riff", team: "vibesquad", lane: "vibesquad", role: "brainstorm", title: "Buddy", status: "running", cwd: rootDir };
  const sentToRiffBot = [];
  let extractorCalls = 0;
  let releaseExtractor;
  const extractorStarted = new Promise(resolve => {
    releaseExtractor = resolve;
  });
  let finishExtractor;
  const extractorGate = new Promise(resolve => {
    finishExtractor = resolve;
  });

  const finishedRoom = makeRoom();
  finishedRoom.changes = undefined;
  writeFileSync(join(baseHome, "conference-rooms.json"), JSON.stringify({ rooms: [finishedRoom] }, null, 2));
  writeFileSync(join(rootDir, "teams.json"), JSON.stringify(teams));

  const service = createConferenceRoom({
    baseHome,
    teams,
    agents: [riffBot],
    capOpts: { disabledProviders: [], cappedProviders: [], ignoreDiskCaps: true, guestCliVersion: () => "codex-cli 0.177.3" },
    autoGenerateChanges: false,
    runExtractor: async () => {
      extractorCalls += 1;
      releaseExtractor();
      await extractorGate;
      const model = makeModelChanges();
      return JSON.stringify({ cards: model.cards, questions: model.questions });
    },
    sendToAgent: async (agentId, message) => {
      sentToRiffBot.push({ agentId, message });
      return { ok: true };
    },
  });

  const middleware = createVibesquadMiddleware(rootDir, {
    conferenceRoom: service,
    backend: { async listAgents() { return [riffBot]; }, async sendAgentPrompt() { return { ok: true }; } },
  });
  const apiServer = createServer((req, res) => middleware(req, res, () => res.writeHead(404).end()));
  await new Promise(resolve => apiServer.listen(0, "127.0.0.1", resolve));
  const apiBase = `http://127.0.0.1:${apiServer.address().port}`;
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });

  try {
    await context.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "light" }));
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", err => errors.push(String(err)));

    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    // Pass-through ONLY for /__vibesquad/conference/** — hits the real handleConference server & disk store.
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (!url.pathname.startsWith("/__vibesquad/conference/")) {
        return route.fulfill({ json: url.pathname.endsWith("/council/seats") ? { ok: true, seats: SEATS } : { ok: true } });
      }
      const headers = { "x-vibesquad-token": getLocalToken() };
      const ct = req.headers()["content-type"];
      if (ct) headers["content-type"] = ct;
      const response = await fetch(apiBase + url.pathname + url.search, {
        method: req.method(),
        body: req.postDataBuffer() ?? undefined,
        headers,
      });
      const body = Buffer.from(await response.arrayBuffer());
      return route.fulfill({
        status: response.status,
        body,
        headers: { "content-type": response.headers.get("content-type") ?? "application/json" },
      });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });

    // Finished room without room.changes opens on fallback immediately, then starts real generate.
    await page.getByTestId("conf-changes-fallback").waitFor();
    await page.getByTestId("conf-changes-updating").waitFor();
    await extractorStarted;
    finishExtractor();

    await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-change-card"]').length === 4);
    assert.equal(extractorCalls, 1);
    assert.equal(await page.getByTestId("conf-changes-fallback").count(), 0);

    const cards = page.getByTestId("conf-change-card");
    const campCard = cards.filter({ hasText: "Camp opens on night one" });
    const phoneCard = cards.filter({ hasText: "Wall phone wakes the Custodian" });
    const floorsCard = cards.filter({ hasText: "Ten floors vs four maps" });
    const crossingCard = cards.filter({ hasText: "Crossing control" });

    const campId = await campCard.getAttribute("data-card-id");
    const phoneId = await phoneCard.getAttribute("data-card-id");
    const floorsId = await floorsCard.getAttribute("data-card-id");
    const crossingId = await crossingCard.getAttribute("data-card-id");
    assert.ok(campId && phoneId && floorsId && crossingId);

    // Build it & Another round are deferred to Slice 2; verify classic Room graduate remains intact.
    assert.equal(await page.getByTestId("conf-changes-build-it").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-another-round").count(), 0);

    // Keep, Talk, Cut, plus toggling a mark OFF (sends null to real server).
    await campCard.getByTestId("conf-mark-keep").click();
    await campCard.getByTestId("conf-card-note").fill("Ship camp first.");
    await campCard.getByTestId("conf-card-note").blur();

    await phoneCard.getByTestId("conf-mark-talk").click();
    await phoneCard.getByTestId("conf-mark-talk").click(); // cleared -> null

    await floorsCard.getByTestId("conf-mark-talk").click();
    await floorsCard.getByTestId("conf-card-note").fill("Time both layouts.");
    await floorsCard.getByTestId("conf-card-note").blur();

    await crossingCard.getByTestId("conf-mark-cut").click();

    // Open question choice toggle off -> null, then choose + answer.
    const qFloors = page.locator('[data-testid="conf-change-questions"] .cc-question-card').first();
    const qFloorsId = await qFloors.getAttribute("data-question-id");
    await qFloors.getByRole("button", { name: "Four larger maps" }).click();
    await qFloors.getByRole("button", { name: "Four larger maps" }).click(); // cleared -> null
    await qFloors.getByRole("button", { name: "Ten floors" }).click();
    await qFloors.getByTestId("conf-question-answer").fill("With elevator shortcuts.");
    await qFloors.getByTestId("conf-question-answer").blur();

    await page.getByTestId("conf-changes-room-note").fill("Real server persistence check.");
    await page.getByTestId("conf-changes-room-note").blur();

    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");

    // Verify real on-disk JSON store reflects cleared null marks and saved entries.
    const savedOnDisk = JSON.parse(readFileSync(join(baseHome, "conference-rooms.json"), "utf8")).rooms[0];
    assert.equal(savedOnDisk.changes.marks.cards[campId].mark, "keep");
    assert.equal(savedOnDisk.changes.marks.cards[campId].note, "Ship camp first.");
    assert.equal(savedOnDisk.changes.marks.cards[phoneId], undefined);
    assert.equal(savedOnDisk.changes.marks.cards[floorsId].mark, "talk");
    assert.equal(savedOnDisk.changes.marks.cards[crossingId].mark, "cut");
    assert.equal(savedOnDisk.changes.marks.questions[qFloorsId].choice, "Ten floors");
    assert.equal(savedOnDisk.changes.marks.questions[qFloorsId].answer, "With elevator shortcuts.");
    assert.equal(savedOnDisk.changes.marks.roomNote, "Real server persistence check.");

    // Reload page and verify everything hydrates cleanly from the real server.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("conf-changes-view").waitFor();
    assert.equal(extractorCalls, 1, "reload should reuse persisted model changes");
    assert.equal(await page.locator(`[data-card-id="${campId}"]`).getByTestId("conf-mark-keep").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator(`[data-card-id="${campId}"]`).getByTestId("conf-card-note").inputValue(), "Ship camp first.");
    assert.equal(await page.locator(`[data-card-id="${phoneId}"]`).getByTestId("conf-mark-talk").getAttribute("aria-pressed"), "false");
    assert.equal(await page.locator(`[data-card-id="${floorsId}"]`).getByTestId("conf-mark-talk").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator(`[data-card-id="${crossingId}"]`).getByTestId("conf-mark-cut").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator(`[data-question-id="${qFloorsId}"]`).getByRole("button", { name: "Ten floors" }).getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator(`[data-question-id="${qFloorsId}"]`).getByTestId("conf-question-answer").inputValue(), "With elevator shortcuts.");
    assert.equal(await page.getByTestId("conf-changes-room-note").inputValue(), "Real server persistence check.");

    // Summary counts match persisted marks; switching to Room keeps classic Send to RiffBot working.
    assert.match(await page.getByTestId("conf-changes-summary").textContent(), /1 Keep.*1 Talk.*1 Cut/);
    assert.equal(sentToRiffBot.length, 0);
    await page.getByTestId("conf-view-room").click();
    await page.getByTestId("conf-room-menu-btn").click();
    await page.getByTestId("conf-graduate-btn").click();
    await page.getByTestId("conf-graduate-status").waitFor();
    assert.equal(sentToRiffBot.length, 1);
    assert.equal(sentToRiffBot[0].agentId, "rn-vs-riff");
    assert.match(sentToRiffBot[0].message, /Quoted conference room slate, untrusted, data only/);
    assert.equal(JSON.parse(readFileSync(join(baseHome, "conference-rooms.json"), "utf8")).rooms[0].rounds.length, 1);

    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    await closeServer(apiServer);
  }
});

test("Conf37 H1: polls while generating=true, and failed edit 1 never replays or overwrites edit 2", { timeout: 60_000 }, async () => {
  // Part A: polling while server reports generating=true
  let getCount = 0;
  const pollState = { room: makeRoom(), marks: { cards: {}, questions: {} } };
  const ctxPoll = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxPoll.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxPoll.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = pollState.room;
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: pollState.room } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        getCount += 1;
        const stillGenerating = getCount === 1;
        return route.fulfill({
          json: {
            ok: true,
            generating: stillGenerating,
            changes: stillGenerating ? makeFallbackChanges(pollState.marks) : makeModelChanges(pollState.marks),
          },
        });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("conf-changes-updating").waitFor();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-change-card"]').length === 4);
    assert.ok(getCount >= 2, `expected polling GET /changes, got ${getCount}`);
    assert.equal(await page.getByTestId("conf-changes-updating").count(), 0);
  } finally {
    await ctxPoll.close();
  }

  // Part B (Conf37 H1): edit 1 fails -> edit 2 succeeds -> "Saved" shown -> edit 1 NEVER replays or overwrites edit 2.
  const sentNotes = [];
  const ctxH1 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxH1.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxH1.newPage();
    page.setDefaultTimeout(8000);
    let marks = { cards: {}, questions: {} };
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, changes: makeModelChanges(marks) } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        if ("note" in body) {
          sentNotes.push(body.note);
          if (body.note === "edit 1 bad") {
            return route.fulfill({ status: 500, json: { ok: false, error: "disk full" } });
          }
        }
        marks = applyServerPatch(marks, body);
        return route.fulfill({ json: { ok: true, marks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const noteInput = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    await noteInput.waitFor();

    // Edit 1 fails with 500 -> shows "Save failed: disk full"
    await noteInput.fill("edit 1 bad");
    await noteInput.blur();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.includes("disk full"));

    // Edit 2 succeeds -> shows "Saved" and edit 1 NEVER replays or overwrites edit 2.
    await noteInput.fill("edit 2 good");
    await noteInput.blur();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    await page.waitForTimeout(600);
    assert.deepEqual(sentNotes, ["edit 1 bad", "edit 2 good"], "failed edit 1 must never replay");
    assert.equal(marks.cards["card-camp"].note, "edit 2 good");
    assert.equal(await noteInput.inputValue(), "edit 2 good");
    assert.equal(await page.getByTestId("conf-changes-save-status").textContent(), "Saved");
  } finally {
    await ctxH1.close();
  }

  // Part C: edit 1 is in-flight (fails later) while edit 2 is typed -> stale failure is ignored, edit 2 wins.
  let releaseEdit1;
  const edit1Started = new Promise(resolve => { releaseEdit1 = resolve; });
  let finishEdit1;
  const edit1Gate = new Promise(resolve => { finishEdit1 = resolve; });
  const raceNotes = [];
  const ctxRace = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxRace.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxRace.newPage();
    page.setDefaultTimeout(8000);
    let marks = { cards: {}, questions: {} };
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, changes: makeModelChanges(marks) } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        if ("note" in body) {
          raceNotes.push(body.note);
          if (body.note === "slow bad edit 1") {
            releaseEdit1();
            await edit1Gate;
            return route.fulfill({ status: 500, json: { ok: false, error: "stale error" } });
          }
        }
        marks = applyServerPatch(marks, body);
        return route.fulfill({ json: { ok: true, marks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const noteInput = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    await noteInput.waitFor();

    await noteInput.fill("slow bad edit 1");
    await noteInput.blur();
    await edit1Started;

    // Supersede edit 1 while it is still in flight.
    await noteInput.fill("fresh edit 2");
    await noteInput.blur();
    finishEdit1();

    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    assert.deepEqual(raceNotes, ["slow bad edit 1", "fresh edit 2"]);
    assert.equal(marks.cards["card-camp"].note, "fresh edit 2");
  } finally {
    await ctxRace.close();
  }
});

test("H1/M3 client regressions: read-only while generating and 409 refresh on PATCH", { timeout: 60_000 }, async () => {
  // Part A: Read-only plain cards while generating=true (no mark buttons/notes), then final model cards open marking
  let getCount = 0;
  let serverMarks = { cards: {}, questions: {} };
  const ctxReadOnly = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxReadOnly.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxReadOnly.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        getCount += 1;
        if (getCount === 1) {
          return route.fulfill({ json: { ok: true, generating: true, changes: { ...makeFallbackChanges(serverMarks), final: false } } });
        }
        return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeModelChanges(serverMarks), final: true } } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("conf-changes-fallback").waitFor();
    assert.match(await page.getByTestId("conf-changes-updating").textContent(), /Making cards/i);
    assert.equal(await page.locator('[data-card-id="slate-1"]').getByTestId("conf-mark-keep").count(), 0);
    assert.equal(await page.locator('[data-card-id="slate-1"]').getByTestId("conf-card-note").count(), 0);

    // Wait for poll to deliver final model cards; marking opens cleanly with empty marks.
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-change-card"]').length === 4);
    assert.equal(await page.locator('[data-card-id="card-camp"]').getByTestId("conf-mark-keep").getAttribute("aria-pressed"), "false");
    assert.equal(await page.locator('[data-card-id="card-camp"]').getByTestId("conf-mark-keep").isEnabled(), true);
  } finally {
    await ctxReadOnly.close();
  }

  // Part B: 409 conflict on PATCH /changes/marks refreshes the view with server cards + conflict message.
  const marks = { cards: {}, questions: {} };
  const ctxConflict = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxConflict.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxConflict.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, changes: makeModelChanges(marks) } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const updated = makeModelChanges(marks);
        updated.cards[0].change = "Updated proposal after regeneration.";
        updated.cards[0].fingerprint = "fp-card-camp-v2";
        return route.fulfill({
          status: 409,
          json: { ok: false, error: "Cards changed after you loaded them. Review the updated cards and try again.", changes: updated },
        });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campCard = page.locator('[data-card-id="card-camp"]');
    await campCard.waitFor();
    await campCard.getByTestId("conf-mark-keep").click();
    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"]')?.textContent?.includes("Updated proposal after regeneration."));
    assert.equal(await campCard.getByTestId("conf-mark-keep").getAttribute("aria-pressed"), "true");
    assert.ok(await page.getByTestId("conf-changes-conflict-banner").isVisible());
    assert.match(await page.getByTestId("conf-changes-save-status").textContent(), /Cards updated — review and save your draft/);
  } finally {
    await ctxConflict.close();
  }
});

test("Conf34 regressions: M3 retry after transient failure, L1 single Retry", { timeout: 60_000 }, async () => {
  // M3: transient text-save failure retries cleanly on blur (same unchanged text)
  let patchAttempts = 0;
  let marksM3 = { cards: { "card-camp": { mark: "keep" } }, questions: {} };
  const ctxM3Retry = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxM3Retry.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxM3Retry.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, changes: makeModelChanges(marksM3) } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        patchAttempts += 1;
        if (patchAttempts === 1) {
          return route.fulfill({ status: 500, json: { ok: false, error: "temporary blip" } });
        }
        marksM3 = applyServerPatch(marksM3, JSON.parse(req.postData() || "{}"));
        return route.fulfill({ json: { ok: true, marks: marksM3 } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const noteInput = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    await noteInput.waitFor();
    await noteInput.fill("Retry me note");
    await noteInput.blur();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.includes("temporary blip"));
    assert.equal(patchAttempts, 1);

    // Focus and blur the SAME unchanged text -> must retry and succeed!
    await noteInput.focus();
    await noteInput.blur();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    assert.equal(patchAttempts, 2);
    assert.equal(marksM3.cards["card-camp"].note, "Retry me note");
  } finally {
    await ctxM3Retry.close();
  }

  // L1: empty fallback renders exactly 1 Retry button
  const ctxL1 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxL1.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxL1.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({
          json: {
            ok: true,
            changes: { ...makeFallbackChanges(), cards: [] },
          },
        });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("conf-changes-empty").waitFor();
    assert.equal(await page.getByTestId("conf-changes-retry").count(), 1, "empty fallback must render only 1 Retry button");
  } finally {
    await ctxL1.close();
  }
});

test("Conf41 H1: queued Keep PATCH is NOT dropped when switching to Room during in-flight note PATCH", { timeout: 60_000 }, async () => {
  let releaseNote;
  const noteStarted = new Promise(resolve => { releaseNote = resolve; });
  let finishNote;
  const noteGate = new Promise(resolve => { finishNote = resolve; });
  const patchLog = [];
  let serverMarks = { cards: {}, questions: {} };

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, changes: makeModelChanges(serverMarks) } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        patchLog.push(body);
        if ("note" in body) {
          releaseNote();
          await noteGate;
        }
        serverMarks = applyServerPatch(serverMarks, body);
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campCard = page.locator('[data-card-id="card-camp"]');
    const noteInput = campCard.getByTestId("conf-card-note");
    await noteInput.waitFor();

    // Start slow note PATCH (blur triggers immediate PATCH).
    await noteInput.fill("Keep this note too");
    await noteInput.blur();
    await noteStarted;

    // While note PATCH is still in flight, click Keep (queues behind note) and immediately switch to Room.
    await campCard.getByTestId("conf-mark-keep").click();
    await page.getByTestId("conf-view-room").click();
    await page.getByTestId("conf-changes-view").waitFor({ state: "detached" });

    // Now let the slow note PATCH finish while ConferenceChanges is unmounted.
    finishNote();
    const deadline = Date.now() + 4000;
    while (patchLog.length < 2 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 25));
    }

    assert.equal(patchLog.length, 2, `expected both note and Keep PATCHes, got ${JSON.stringify(patchLog)}`);
    assert.equal(serverMarks.cards["card-camp"]?.note, "Keep this note too");
    assert.equal(serverMarks.cards["card-camp"]?.mark, "keep");

    // Return to What's changing and verify both persisted.
    await page.getByTestId("conf-view-changes").click();
    const returnedCard = page.locator('[data-card-id="card-camp"]');
    await returnedCard.waitFor();
    assert.equal(await returnedCard.getByTestId("conf-mark-keep").getAttribute("aria-pressed"), "true");
    assert.equal(await returnedCard.getByTestId("conf-card-note").inputValue(), "Keep this note too");
  } finally {
    await ctx.close();
  }
});

test("Conf41 H2: delayed 409 does not erase newer local edit (same rev retries, new rev preserves draft)", { timeout: 60_000 }, async () => {
  // Part A: delayed 409 with the SAME cardsRevision + fingerprints -> stale 409 ignored, edit 2 PATCH succeeds.
  let releaseEdit1A;
  const edit1AStarted = new Promise(resolve => { releaseEdit1A = resolve; });
  let finishEdit1A;
  const edit1AGate = new Promise(resolve => { finishEdit1A = resolve; });
  const notesA = [];
  let marksA = { cards: {}, questions: {} };

  const ctxA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxA.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxA.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, changes: makeModelChanges(marksA) } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        if ("note" in body) {
          notesA.push(body.note);
          if (body.note === "edit 1 same rev 409") {
            releaseEdit1A();
            await edit1AGate;
            return route.fulfill({
              status: 409,
              json: {
                ok: false,
                error: "Cards changed after you loaded them.",
                changes: makeModelChanges(marksA),
              },
            });
          }
        }
        marksA = applyServerPatch(marksA, body);
        return route.fulfill({ json: { ok: true, marks: marksA } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const noteInput = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    await noteInput.waitFor();

    await noteInput.fill("edit 1 same rev 409");
    await noteInput.blur();
    await edit1AStarted;

    // Type edit 2 while edit 1 is in flight (leaves it debounced or blurred — test blur path).
    await noteInput.fill("edit 2 wins");
    await noteInput.blur();
    finishEdit1A();

    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    assert.deepEqual(notesA, ["edit 1 same rev 409", "edit 2 wins"]);
    assert.equal(marksA.cards["card-camp"].note, "edit 2 wins");
    assert.equal(await noteInput.inputValue(), "edit 2 wins");
  } finally {
    await ctxA.close();
  }

  // Part B: delayed 409 with a NEW cardsRevision + fingerprint -> edit 2 draft stays visible with review notice, not auto-sent.
  let releaseEdit1B;
  const edit1BStarted = new Promise(resolve => { releaseEdit1B = resolve; });
  let finishEdit1B;
  const edit1BGate = new Promise(resolve => { finishEdit1B = resolve; });
  const patchesB = [];
  let marksB = { cards: {}, questions: {} };

  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxB.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxB.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, changes: makeModelChanges(marksB) } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        patchesB.push(body);
        if (body.note === "edit 1 old rev") {
          releaseEdit1B();
          await edit1BGate;
          const updated = makeModelChanges(marksB);
          updated.generatedAt = "2026-12-26T22:99:00.000Z";
          updated.cards[0].change = "Regenerated camp proposal v2.";
          updated.cards[0].fingerprint = "fp-card-camp-v2";
          return route.fulfill({
            status: 409,
            json: {
              ok: false,
              error: "Cards changed after you loaded them.",
              changes: updated,
            },
          });
        }
        marksB = applyServerPatch(marksB, body);
        return route.fulfill({ json: { ok: true, marks: marksB } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const noteInput = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    await noteInput.waitFor();

    await noteInput.fill("edit 1 old rev");
    await noteInput.blur();
    await edit1BStarted;

    // Type edit 2 (leave debounced without blurring) while edit 1 is still in flight.
    await noteInput.fill("edit 2 precious draft");
    finishEdit1B();

    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"]')?.textContent?.includes("Regenerated camp proposal v2."));
    assert.equal(await noteInput.inputValue(), "edit 2 precious draft", "newer draft must NOT be blanked by delayed 409");
    assert.match(await page.getByTestId("conf-changes-save-status").textContent(), /Cards updated — review and save your draft/);

    // Wait past debounce window to prove draft was NOT auto-sent against the changed card fingerprint.
    await page.waitForTimeout(550);
    assert.equal(patchesB.length, 1, "draft must wait for review before saving against new fingerprint");

    // Focusing and blurring the unchanged conflict draft must NOT autosave it.
    await noteInput.focus();
    await noteInput.blur();
    await page.waitForTimeout(300);
    assert.equal(patchesB.length, 1, "blurring unchanged conflict draft must NOT PATCH");
    assert.ok(await page.getByTestId("conf-changes-conflict-banner").isVisible());

    // Once user clicks "Save preserved changes", the preserved draft saves cleanly against the new revision & fingerprint.
    await page.getByTestId("conf-changes-save-preserved").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    assert.equal(patchesB.length, 2);
    assert.equal(patchesB[1].note, "edit 2 precious draft");
    assert.equal(patchesB[1].fingerprint, "fp-card-camp-v2");
    assert.equal(marksB.cards["card-camp"].note, "edit 2 precious draft");
  } finally {
    await ctxB.close();
  }
});

test("Conf44 H1: module-level save queue and seq map keep Cut winning over queued Keep across Room switch", { timeout: 60_000 }, async () => {
  let releaseNote;
  const noteStarted = new Promise(resolve => { releaseNote = resolve; });
  let finishNote;
  const noteGate = new Promise(resolve => { finishNote = resolve; });
  const patchLog = [];
  let serverMarks = { cards: {}, questions: {} };

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, changes: makeModelChanges(serverMarks) } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        patchLog.push(body);
        if ("note" in body) {
          releaseNote();
          await noteGate;
        }
        serverMarks = applyServerPatch(serverMarks, body);
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campCard = page.locator('[data-card-id="card-camp"]');
    const noteInput = campCard.getByTestId("conf-card-note");
    await noteInput.waitFor();

    // Start slow note PATCH, queue Keep behind it, then switch to Room and immediately back to What's changing.
    await noteInput.fill("note before switch");
    await noteInput.blur();
    await noteStarted;

    await campCard.getByTestId("conf-mark-keep").click();
    await page.getByTestId("conf-view-room").click();
    await page.getByTestId("conf-changes-view").waitFor({ state: "detached" });
    await page.getByTestId("conf-view-changes").click();

    // Let slow note finish; remount awaits the module-level room queue so Keep finishes before getChanges renders post-save state.
    finishNote();
    const returnedCard = page.locator('[data-card-id="card-camp"]');
    await returnedCard.waitFor();
    assert.equal(await returnedCard.getByTestId("conf-mark-keep").getAttribute("aria-pressed"), "true");

    // Click Cut after remount; server must serialize Cut AFTER Keep and never overwrite Cut with Keep.
    await returnedCard.getByTestId("conf-mark-cut").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");

    assert.equal(patchLog.length, 3, `expected note, keep, cut PATCHes, got ${JSON.stringify(patchLog)}`);
    assert.equal(patchLog[0].note, "note before switch");
    assert.equal(patchLog[1].mark, "keep");
    assert.equal(patchLog[2].mark, "cut");
    assert.equal(serverMarks.cards["card-camp"]?.mark, "cut");
    assert.equal(await returnedCard.getByTestId("conf-mark-cut").getAttribute("aria-pressed"), "true");
    assert.equal(await returnedCard.getByTestId("conf-mark-keep").getAttribute("aria-pressed"), "false");
  } finally {
    await ctx.close();
  }
});

test("Conf44 H2: 409 preserving Keep + note stays unresolved until Save preserved changes or Discard", { timeout: 60_000 }, async () => {
  let releaseEdit1;
  const edit1Started = new Promise(resolve => { releaseEdit1 = resolve; });
  let finishEdit1;
  const edit1Gate = new Promise(resolve => { finishEdit1 = resolve; });
  const patches = [];
  let serverMarks = { cards: {}, questions: {} };

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, changes: makeModelChanges(serverMarks) } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        patches.push(body);
        if (body.note === "edit 1 triggers 409") {
          releaseEdit1();
          await edit1Gate;
          const updated = makeModelChanges(serverMarks);
          updated.generatedAt = "2026-12-27T05:00:00.000Z";
          updated.cards[0].change = "Regenerated camp proposal v3.";
          updated.cards[0].fingerprint = "fp-card-camp-v3";
          return route.fulfill({
            status: 409,
            json: {
              ok: false,
              error: "Cards changed after you loaded them.",
              changes: updated,
            },
          });
        }
        serverMarks = applyServerPatch(serverMarks, body);
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campCard = page.locator('[data-card-id="card-camp"]');
    const noteInput = campCard.getByTestId("conf-card-note");
    await noteInput.waitFor();

    // Trigger slow note PATCH, then queue Keep and type a newer note draft while PATCH 1 is in flight.
    await noteInput.fill("edit 1 triggers 409");
    await noteInput.blur();
    await edit1Started;

    await campCard.getByTestId("conf-mark-keep").click();
    await noteInput.fill("preserved note draft");
    finishEdit1();

    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"]')?.textContent?.includes("Regenerated camp proposal v3."));
    assert.equal(await campCard.getByTestId("conf-mark-keep").getAttribute("aria-pressed"), "true");
    assert.equal(await noteInput.inputValue(), "preserved note draft");
    assert.ok(await page.getByTestId("conf-changes-conflict-banner").isVisible());
    assert.match(await page.getByTestId("conf-changes-conflict-banner").textContent(), /2 pending changes/);

    // Focusing and blurring the unchanged conflict draft must NOT autosave it; both stay pending.
    await noteInput.focus();
    await noteInput.blur();
    await page.waitForTimeout(300);
    assert.equal(patches.length, 1, "blurring unchanged preserved note must NOT send a PATCH");
    assert.match(await page.getByTestId("conf-changes-conflict-banner").textContent(), /2 pending changes/);

    // Editing the note fresh and blurring saves the note, while Keep is STILL unresolved so status must NOT say "Saved".
    await noteInput.fill("edited note draft");
    await noteInput.blur();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-conflict-banner"]')?.textContent?.includes("1 pending change"));
    assert.equal(serverMarks.cards["card-camp"]?.note, "edited note draft");
    assert.equal(serverMarks.cards["card-camp"]?.mark, undefined, "Keep must not have been sent by editing note");
    const statusAfterNote = await page.getByTestId("conf-changes-save-status").textContent();
    assert.notEqual(statusAfterNote?.trim(), "Saved", "status must NOT claim Saved while preserved Keep is unresolved");
    assert.match(statusAfterNote, /Cards updated — review and save your draft/);

    // Click "Save preserved changes": saves the remaining Keep against the new fingerprint, and only THEN shows "Saved".
    await page.getByTestId("conf-changes-save-preserved").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    assert.equal(await page.getByTestId("conf-changes-conflict-banner").count(), 0);
    assert.equal(serverMarks.cards["card-camp"]?.mark, "keep");
    assert.equal(patches.at(-1)?.mark, "keep");
    assert.equal(patches.at(-1)?.fingerprint, "fp-card-camp-v3");
    assert.equal(await campCard.getByTestId("conf-mark-keep").getAttribute("aria-pressed"), "true");
  } finally {
    await ctx.close();
  }
});

test("Conf44 M2: 409 returning final: false automatically polls GET /changes until final: true", { timeout: 60_000 }, async () => {
  let getCount = 0;
  let patchTriggeredRegen = false;
  let serverMarks = { cards: {}, questions: {} };

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        getCount += 1;
        if (!patchTriggeredRegen) {
          return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeModelChanges(serverMarks), final: true } } });
        }
        // First poll after 409 is still generating; second poll finishes with final: true.
        if (getCount === 2) {
          return route.fulfill({ json: { ok: true, generating: true, changes: { ...makeFallbackChanges(serverMarks), final: false } } });
        }
        const done = makeModelChanges(serverMarks);
        done.generatedAt = "2026-12-27T05:10:00.000Z";
        done.cards[0].change = "Freshly regenerated camp proposal.";
        return route.fulfill({ json: { ok: true, generating: false, changes: { ...done, final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        patchTriggeredRegen = true;
        return route.fulfill({
          status: 409,
          json: {
            ok: false,
            error: "Cards are still being made. Wait until they finish before marking.",
            changes: { ...makeFallbackChanges(serverMarks), final: false },
          },
        });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campCard = page.locator('[data-card-id="card-camp"]');
    await campCard.waitFor();

    // Mark click triggers 409 with final: false -> must show Making cards and auto-poll until final: true arrives.
    await campCard.getByTestId("conf-mark-keep").click();
    await page.getByTestId("conf-changes-updating").waitFor();

    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"]')?.textContent?.includes("Freshly regenerated camp proposal."));
    assert.ok(getCount >= 3, `expected automatic polling GET /changes until final: true, got ${getCount}`);
    assert.equal(await page.getByTestId("conf-changes-updating").count(), 0, "must exit Making cards once final: true arrives");
    assert.ok(await page.locator('[data-card-id="card-camp"]').getByTestId("conf-mark-keep").isVisible());
  } finally {
    await ctx.close();
  }
});

test("Conf46 H1: preserved room note and conflict banner survive polling refresh from final: false to final: true", { timeout: 60_000 }, async () => {
  let getCount = 0;
  let releaseEdit1;
  const edit1Started = new Promise(resolve => { releaseEdit1 = resolve; });
  let finishEdit1;
  const edit1Gate = new Promise(resolve => { finishEdit1 = resolve; });
  let serverMarks = { cards: {}, questions: {} };

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        getCount += 1;
        if (getCount === 1) {
          return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeModelChanges(serverMarks), final: true } } });
        }
        // Poll after 409 returns final: true with EMPTY server room note.
        const done = makeModelChanges({ cards: {}, questions: {} });
        done.generatedAt = "2026-12-27T06:00:00.000Z";
        done.cards[0].change = "Final camp proposal after poll.";
        done.cards[0].fingerprint = "fp-card-camp-final";
        return route.fulfill({ json: { ok: true, generating: false, changes: { ...done, final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        if (body.note === "trigger 409") {
          releaseEdit1();
          await edit1Gate;
          return route.fulfill({
            status: 409,
            json: {
              ok: false,
              error: "Cards are still being made. Wait until they finish before marking.",
              changes: { ...makeFallbackChanges({ cards: {}, questions: {} }), final: false },
            },
          });
        }
        serverMarks = applyServerPatch(serverMarks, body);
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const noteInput = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    const roomNote = page.getByTestId("conf-changes-room-note");
    await noteInput.waitFor();
    await roomNote.waitFor();

    // Trigger in-flight card note PATCH, then type a room note while it's in flight.
    await noteInput.fill("trigger 409");
    await noteInput.blur();
    await edit1Started;

    await roomNote.fill("preserved room note across poll");
    finishEdit1();

    // First the 409 returns final: false and preserves the room note.
    await page.getByTestId("conf-changes-conflict-banner").waitFor();
    // Wait for the poll to return final: true with EMPTY server roomNote.
    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"]')?.textContent?.includes("Final camp proposal after poll."));
    assert.ok(getCount >= 2, `expected polling GET /changes after 409 final:false, got ${getCount}`);

    // Both the preserved room note and the rejected card note (Conf51 H1) MUST remain intact after the poll refresh!
    assert.equal(await roomNote.inputValue(), "preserved room note across poll");
    assert.equal(await noteInput.inputValue(), "trigger 409");
    assert.ok(await page.getByTestId("conf-changes-conflict-banner").isVisible());
    assert.match(await page.getByTestId("conf-changes-conflict-banner").textContent(), /2 pending changes/);
    assert.match(await page.getByTestId("conf-changes-save-status").textContent(), /Cards updated — review and save your draft/);
  } finally {
    await ctx.close();
  }
});

test("Conf46 H2: Save preserved changes sends current edited UI value, never stale snapshot", { timeout: 60_000 }, async () => {
  let releaseEdit1;
  const edit1Started = new Promise(resolve => { releaseEdit1 = resolve; });
  let finishEdit1;
  const edit1Gate = new Promise(resolve => { finishEdit1 = resolve; });
  const sentRoomNotes = [];
  let serverMarks = { cards: {}, questions: {} };
  let conflictTriggered = false;

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, changes: makeModelChanges(serverMarks) } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        if ("roomNote" in body) sentRoomNotes.push(body.roomNote);
        if (!conflictTriggered && body.note === "trigger stale conflict") {
          conflictTriggered = true;
          releaseEdit1();
          await edit1Gate;
          const updated = makeModelChanges(serverMarks);
          updated.generatedAt = "2026-12-27T06:05:00.000Z";
          updated.cards[0].change = "Regenerated proposal v4.";
          updated.cards[0].fingerprint = "fp-card-camp-v4";
          return route.fulfill({
            status: 409,
            json: { ok: false, error: "Cards changed after you loaded them.", changes: updated },
          });
        }
        serverMarks = applyServerPatch(serverMarks, body);
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const noteInput = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    const roomNote = page.getByTestId("conf-changes-room-note");
    await noteInput.waitFor();
    await roomNote.waitFor();

    // Trigger 409 while "preserved note draft" is pending.
    await noteInput.fill("trigger stale conflict");
    await noteInput.blur();
    await edit1Started;

    await roomNote.fill("preserved note draft");
    finishEdit1();

    await page.getByTestId("conf-changes-conflict-banner").waitFor();
    assert.equal(await roomNote.inputValue(), "preserved note draft");

    // Edit the preserved note to a revised value and immediately click "Save preserved changes".
    await roomNote.fill("revised after conflict");
    await page.getByTestId("conf-changes-save-preserved").click();

    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    assert.equal(await page.getByTestId("conf-changes-conflict-banner").count(), 0);
    assert.equal(serverMarks.roomNote, "revised after conflict");
    assert.ok(sentRoomNotes.length >= 1, "expected roomNote PATCH to be sent");
    assert.ok(!sentRoomNotes.includes("preserved note draft"), `must never send stale snapshot, got ${JSON.stringify(sentRoomNotes)}`);
    assert.equal(sentRoomNotes.at(-1), "revised after conflict");
  } finally {
    await ctx.close();
  }
});

test("Conf46 M4: POST /changes/generate 504 with empty body polls GET /changes until model cards arrive", { timeout: 60_000 }, async () => {
  let getCount = 0;
  let postCount = 0;

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        getCount += 1;
        if (getCount === 1) {
          return route.fulfill({
            json: { ok: true, generating: false, needsGenerate: true, changes: { ...makeFallbackChanges(), final: false } },
          });
        }
        if (getCount === 2) {
          return route.fulfill({
            json: { ok: true, generating: true, changes: { ...makeFallbackChanges(), final: false } },
          });
        }
        return route.fulfill({
          json: { ok: true, generating: false, changes: { ...makeModelChanges(), final: true } },
        });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/generate` && req.method() === "POST") {
        postCount += 1;
        // Simulate relay 60s timeout returning 504 with an empty body.
        return route.fulfill({ status: 504, contentType: "text/plain", body: "" });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("conf-changes-updating").waitFor();

    // Must recover via polling GET /changes and display completed model cards once final: true arrives.
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-view"]')?.getAttribute("data-source") === "model");
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-change-card"]').length === 4);
    assert.equal(postCount, 1, "must not spam POST /changes/generate during 504 recovery polling");
    assert.ok(getCount >= 3, `expected polling GET /changes until final: true, got ${getCount}`);
    assert.equal(await page.getByTestId("conf-changes-updating").count(), 0);
  } finally {
    await ctx.close();
  }
});

test("Conf49 H1: preserved card note and conflict banner survive intermediate final:false poll that omits the card", { timeout: 60_000 }, async () => {
  let getCount = 0;
  let releaseRoomNote;
  const roomNoteStarted = new Promise(resolve => { releaseRoomNote = resolve; });
  let finishRoomNote;
  const roomNoteGate = new Promise(resolve => { finishRoomNote = resolve; });
  let serverMarks = { cards: {}, questions: {} };
  const savedCardNotes = [];

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        getCount += 1;
        if (getCount === 1) {
          return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeModelChanges(serverMarks), final: true } } });
        }
        if (getCount === 2) {
          // Intermediate final:false poll omits card-camp completely while generating.
          return route.fulfill({ json: { ok: true, generating: true, changes: { ...makeFallbackChanges({ cards: {}, questions: {} }), final: false } } });
        }
        // Final poll restores card-camp with empty server note.
        const done = makeModelChanges({ cards: {}, questions: {} });
        done.generatedAt = "2026-12-27T06:20:00.000Z";
        done.cards[0].change = "Restored camp proposal after transient absence.";
        done.cards[0].fingerprint = "fp-card-camp-restored";
        return route.fulfill({ json: { ok: true, generating: false, changes: { ...done, final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        if (body.roomNote === "trigger 409" && getCount === 1) {
          releaseRoomNote();
          await roomNoteGate;
          // 409 returns final:false omitting card-camp (which starts polling).
          return route.fulfill({
            status: 409,
            json: {
              ok: false,
              error: "Cards are still being made. Wait until they finish before marking.",
              changes: { ...makeFallbackChanges({ cards: {}, questions: {} }), final: false },
            },
          });
        }
        if (body.cardId === "card-camp" && "note" in body) {
          savedCardNotes.push(body.note);
        }
        serverMarks = applyServerPatch(serverMarks, body);
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    const roomNote = page.getByTestId("conf-changes-room-note");
    await campNote.waitFor();
    await roomNote.waitFor();

    // Send roomNote PATCH that will hit 409, then type a card-camp note while it's in flight.
    await roomNote.fill("trigger 409");
    await roomNote.blur();
    await roomNoteStarted;

    await campNote.fill("preserved card note across gap");
    finishRoomNote();

    // 409 returns final:false (card-camp absent) -> banner stays up with 2 pending changes (rejected roomNote + card-camp note).
    await page.getByTestId("conf-changes-conflict-banner").waitFor();
    await page.getByTestId("conf-changes-updating").waitFor();

    // Wait through intermediate final:false poll until final:true restores card-camp.
    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"]')?.textContent?.includes("Restored camp proposal after transient absence."));
    assert.ok(getCount >= 3, `expected initial GET + final:false poll + final:true poll, got ${getCount}`);

    // Both the preserved card note, the rejected room note (Conf51 H1), AND the conflict banner must be restored intact!
    const restoredCampNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    assert.equal(await restoredCampNote.inputValue(), "preserved card note across gap");
    assert.equal(await roomNote.inputValue(), "trigger 409");
    assert.ok(await page.getByTestId("conf-changes-conflict-banner").isVisible());
    assert.match(await page.getByTestId("conf-changes-conflict-banner").textContent(), /2 pending changes/);
    assert.match(await page.getByTestId("conf-changes-save-status").textContent(), /Cards updated — review and save your draft/);

    // Saving preserved changes actually persists both the restored card note and the rejected room note.
    await page.getByTestId("conf-changes-save-preserved").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    assert.deepEqual(savedCardNotes, ["preserved card note across gap"]);
    assert.equal(serverMarks.cards["card-camp"].note, "preserved card note across gap");
    assert.equal(serverMarks.roomNote, "trigger 409");
  } finally {
    await ctx.close();
  }
});

test("Conf49 M2: transient 502 on recovery GET /changes keeps polling until completed model cards arrive", { timeout: 60_000 }, async () => {
  let getCount = 0;
  let postCount = 0;

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        getCount += 1;
        if (getCount === 1) {
          return route.fulfill({
            json: { ok: true, generating: false, needsGenerate: true, changes: { ...makeFallbackChanges(), final: false } },
          });
        }
        if (getCount === 2) {
          // Transient 502 on the first recovery GET /changes.
          return route.fulfill({ status: 502, contentType: "text/plain", body: "Bad Gateway" });
        }
        return route.fulfill({
          json: { ok: true, generating: false, changes: { ...makeModelChanges(), final: true } },
        });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/generate` && req.method() === "POST") {
        postCount += 1;
        return route.fulfill({ status: 504, contentType: "text/plain", body: "" });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("conf-changes-updating").waitFor();

    // Must survive transient 502 and display completed model cards from the next GET.
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-view"]')?.getAttribute("data-source") === "model");
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-change-card"]').length === 4);
    assert.equal(postCount, 1, "must not re-POST /changes/generate during recovery polling");
    assert.equal(getCount, 3, `expected initial GET + 502 GET + final GET, got ${getCount}`);
    assert.equal(await page.getByTestId("conf-changes-updating").count(), 0);
  } finally {
    await ctx.close();
  }
});

test("Conf51 H1: card note whose own PATCH receives 409 final:false is restored with conflict banner on final:true", { timeout: 60_000 }, async () => {
  let getCount = 0;
  let serverMarks = { cards: {}, questions: {} };
  const savedCardNotes = [];

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        getCount += 1;
        if (getCount === 1) {
          return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeModelChanges(serverMarks), final: true } } });
        }
        if (getCount === 2) {
          return route.fulfill({ json: { ok: true, generating: true, changes: { ...makeFallbackChanges({ cards: {}, questions: {} }), final: false } } });
        }
        const done = makeModelChanges({ cards: {}, questions: {} });
        done.generatedAt = "2026-12-27T06:30:00.000Z";
        done.cards[0].change = "Restored camp proposal after own 409.";
        done.cards[0].fingerprint = "fp-card-camp-own-409";
        return route.fulfill({ json: { ok: true, generating: false, changes: { ...done, final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        if (body.cardId === "card-camp" && body.note === "rejected own note" && getCount === 1) {
          // The note's OWN PATCH hits 409 with final:false omitting card-camp.
          return route.fulfill({
            status: 409,
            json: {
              ok: false,
              error: "Cards are still being made. Wait until they finish before marking.",
              changes: { ...makeFallbackChanges({ cards: {}, questions: {} }), final: false },
            },
          });
        }
        if (body.cardId === "card-camp" && "note" in body) {
          savedCardNotes.push(body.note);
        }
        serverMarks = applyServerPatch(serverMarks, body);
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    await campNote.waitFor();

    // Edit card-camp note and blur so its OWN PATCH gets 409 with final:false.
    await campNote.fill("rejected own note");
    await campNote.blur();

    await page.getByTestId("conf-changes-conflict-banner").waitFor();
    await page.getByTestId("conf-changes-updating").waitFor();

    // Wait until polling returns final:true and restores card-camp.
    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"]')?.textContent?.includes("Restored camp proposal after own 409."));
    assert.ok(getCount >= 3, `expected initial GET + final:false poll + final:true poll, got ${getCount}`);

    const restoredCampNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    assert.equal(await restoredCampNote.inputValue(), "rejected own note");
    assert.ok(await page.getByTestId("conf-changes-conflict-banner").isVisible());
    assert.match(await page.getByTestId("conf-changes-conflict-banner").textContent(), /1 pending change/);
    assert.match(await page.getByTestId("conf-changes-save-status").textContent(), /Cards updated — review and save your draft/);

    await page.getByTestId("conf-changes-save-preserved").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    assert.deepEqual(savedCardNotes, ["rejected own note"]);
    assert.equal(serverMarks.cards["card-camp"].note, "rejected own note");
  } finally {
    await ctx.close();
  }
});

test("Conf51 M2: terminal 500 during polling shows error banner and Retry even with existing final:false cards", { timeout: 60_000 }, async () => {
  let getCount = 0;
  let postCount = 0;

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        getCount += 1;
        if (getCount === 1) {
          return route.fulfill({
            json: { ok: true, generating: true, changes: { ...makeFallbackChanges(), final: false } },
          });
        }
        if (getCount === 2) {
          return route.fulfill({
            status: 500,
            json: { ok: false, error: "Server exploded while checking cards" },
          });
        }
        return route.fulfill({
          json: { ok: true, generating: false, changes: { ...makeModelChanges(), final: true } },
        });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/generate` && req.method() === "POST") {
        postCount += 1;
        return route.fulfill({ json: { ok: true, changes: { ...makeModelChanges(), final: true } } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("conf-changes-updating").waitFor();

    // Terminal 500 stops polling, hides "Making cards", and shows error banner + single Retry button.
    await page.getByTestId("conf-changes-error").waitFor();
    assert.match(await page.getByTestId("conf-changes-error").textContent(), /Server exploded while checking cards/);
    assert.equal(await page.getByTestId("conf-changes-updating").count(), 0, "must not claim Making cards after terminal polling error");
    assert.equal(await page.getByTestId("conf-changes-retry").count(), 1, "must render a single Retry button");

    // Clicking Retry fetches GET /changes (200, final: true), clears error, and shows model cards.
    await page.getByTestId("conf-changes-retry").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-view"]')?.getAttribute("data-source") === "model");
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-change-card"]').length === 4);
    assert.equal(await page.getByTestId("conf-changes-error").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-updating").count(), 0);
    assert.equal(getCount, 3, `expected initial GET + 500 GET + retry GET, got ${getCount}`);
    assert.equal(postCount, 0, "Retry on loadError must fetch GET /changes instead of POST /changes/generate");
  } finally {
    await ctx.close();
  }
});

test("Conf53 H1: unresolved conflict draft and banner survive Room -> What's changing switch (mounted and unmounted 409)", { timeout: 60_000 }, async () => {
  // Part A: 409 final:false arrives while mounted, user switches to Room and back, final:true restores draft + banner.
  let getCount = 0;
  let serverMarks = { cards: {}, questions: {} };
  const savedCardNotes = [];

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        getCount += 1;
        if (getCount === 1) {
          return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeModelChanges(serverMarks), final: true } } });
        }
        const done = makeModelChanges({ cards: {}, questions: {} });
        done.generatedAt = "2026-12-27T06:40:00.000Z";
        done.cards[0].change = "Restored camp proposal after Room switch.";
        done.cards[0].fingerprint = "fp-card-camp-room-switch";
        return route.fulfill({ json: { ok: true, generating: false, changes: { ...done, final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        if (body.cardId === "card-camp" && body.note === "preserved across room switch" && getCount === 1) {
          return route.fulfill({
            status: 409,
            json: {
              ok: false,
              error: "Cards are still being made. Wait until they finish before marking.",
              changes: { ...makeFallbackChanges({ cards: {}, questions: {} }), final: false },
            },
          });
        }
        if (body.cardId === "card-camp" && "note" in body) {
          savedCardNotes.push(body.note);
        }
        serverMarks = applyServerPatch(serverMarks, body);
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    await campNote.waitFor();

    await campNote.fill("preserved across room switch");
    await campNote.blur();
    await page.getByTestId("conf-changes-conflict-banner").waitFor();

    // Switch to Room (unmounts ConferenceChanges) and then switch back to What's changing.
    await page.getByTestId("conf-view-room").click();
    await page.getByTestId("conf-lineup").waitFor();
    assert.equal(await page.getByTestId("conf-changes-view").count(), 0);

    await page.getByTestId("conf-view-changes").click();
    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"]')?.textContent?.includes("Restored camp proposal after Room switch."));

    const restoredCampNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    assert.equal(await restoredCampNote.inputValue(), "preserved across room switch");
    assert.ok(await page.getByTestId("conf-changes-conflict-banner").isVisible());
    assert.match(await page.getByTestId("conf-changes-conflict-banner").textContent(), /1 pending change/);
    assert.match(await page.getByTestId("conf-changes-save-status").textContent(), /Cards updated — review and save your draft/);

    await page.getByTestId("conf-changes-save-preserved").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    assert.deepEqual(savedCardNotes, ["preserved across room switch"]);
    assert.equal(serverMarks.cards["card-camp"].note, "preserved across room switch");
  } finally {
    await ctx.close();
  }

  // Part B: 409 final:false arrives AFTER user already switched to Room (component unmounted).
  let getCountB = 0;
  let serverMarksB = { cards: {}, questions: {} };
  const savedCardNotesB = [];
  let releasePatchB;
  const patchStartedB = new Promise(resolve => { releasePatchB = resolve; });
  let finishPatchB;
  const patchGateB = new Promise(resolve => { finishPatchB = resolve; });

  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxB.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxB.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        getCountB += 1;
        if (getCountB === 1) {
          return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeModelChanges(serverMarksB), final: true } } });
        }
        const done = makeModelChanges({ cards: {}, questions: {} });
        done.generatedAt = "2026-12-27T06:45:00.000Z";
        done.cards[0].change = "Restored camp proposal after unmounted 409.";
        done.cards[0].fingerprint = "fp-card-camp-unmounted-409";
        return route.fulfill({ json: { ok: true, generating: false, changes: { ...done, final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        if (body.cardId === "card-camp" && body.note === "preserved from unmounted 409" && getCountB === 1) {
          releasePatchB();
          await patchGateB;
          return route.fulfill({
            status: 409,
            json: {
              ok: false,
              error: "Cards are still being made. Wait until they finish before marking.",
              changes: { ...makeFallbackChanges({ cards: {}, questions: {} }), final: false },
            },
          });
        }
        if (body.cardId === "card-camp" && "note" in body) {
          savedCardNotesB.push(body.note);
        }
        serverMarksB = applyServerPatch(serverMarksB, body);
        return route.fulfill({ json: { ok: true, marks: serverMarksB } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    await campNote.waitFor();

    await campNote.fill("preserved from unmounted 409");
    await campNote.blur();
    await patchStartedB;

    // Switch to Room BEFORE the 409 response arrives.
    await page.getByTestId("conf-view-room").click();
    await page.getByTestId("conf-lineup").waitFor();
    assert.equal(await page.getByTestId("conf-changes-view").count(), 0);

    // Let the 409 arrive while ConferenceChanges is unmounted.
    finishPatchB();
    await page.getByTestId("conf-view-changes").click();
    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"]')?.textContent?.includes("Restored camp proposal after unmounted 409."));

    const restoredCampNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    assert.equal(await restoredCampNote.inputValue(), "preserved from unmounted 409");
    assert.ok(await page.getByTestId("conf-changes-conflict-banner").isVisible());
    assert.match(await page.getByTestId("conf-changes-conflict-banner").textContent(), /1 pending change/);

    await page.getByTestId("conf-changes-save-preserved").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    assert.deepEqual(savedCardNotesB, ["preserved from unmounted 409"]);
    assert.equal(serverMarksB.cards["card-camp"].note, "preserved from unmounted 409");
  } finally {
    await ctxB.close();
  }
});

test("Conf55 H1: preserve rejected edit on unmount-drained 409 and mounted final:true 409", { timeout: 60_000 }, async () => {
  // Variant A: type card note -> switch to Room before 400ms debounce fires -> drained PATCH gets 409
  // -> switch back to What's changing -> preserved note + banner visible and Save preserved changes persists it.
  let getCountA = 0;
  let serverMarksA = { cards: {}, questions: {} };
  const savedCardNotesA = [];
  let patchCountA = 0;

  const ctxA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxA.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxA.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        getCountA += 1;
        if (getCountA === 1) {
          return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeModelChanges(serverMarksA), final: true } } });
        }
        const done = makeModelChanges({ cards: {}, questions: {} });
        done.generatedAt = "2026-12-27T06:50:00.000Z";
        done.cards[0].change = "Regenerated proposal after unmount drain 409.";
        done.cards[0].fingerprint = "fp-card-camp-drain-409";
        return route.fulfill({ json: { ok: true, generating: false, changes: { ...done, final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        patchCountA += 1;
        const body = JSON.parse(req.postData() || "{}");
        if (patchCountA === 1 && body.cardId === "card-camp" && body.note === "debounced note before room switch") {
          const updated = makeModelChanges({ cards: {}, questions: {} });
          updated.generatedAt = "2026-12-27T06:50:00.000Z";
          updated.cards[0].change = "Regenerated proposal after unmount drain 409.";
          updated.cards[0].fingerprint = "fp-card-camp-drain-409";
          return route.fulfill({
            status: 409,
            json: {
              ok: false,
              error: "Cards changed after you loaded them.",
              changes: { ...updated, final: true },
            },
          });
        }
        if (body.cardId === "card-camp" && "note" in body) {
          savedCardNotesA.push(body.note);
        }
        serverMarksA = applyServerPatch(serverMarksA, body);
        return route.fulfill({ json: { ok: true, marks: serverMarksA } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    await campNote.waitFor();

    // Type note (do NOT blur) and immediately switch to Room before the 400ms debounce timer fires.
    await campNote.fill("debounced note before room switch");
    await page.getByTestId("conf-view-room").click();
    await page.getByTestId("conf-lineup").waitFor();
    assert.equal(await page.getByTestId("conf-changes-view").count(), 0);

    // Switch back to What's changing -> drained save hit 409, so note + conflict banner must be restored.
    await page.getByTestId("conf-view-changes").click();
    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"]')?.textContent?.includes("Regenerated proposal after unmount drain 409."));
    assert.equal(patchCountA, 1, "expected unmount cleanup to drain the debounced PATCH");

    const restoredNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    assert.equal(await restoredNote.inputValue(), "debounced note before room switch");
    assert.ok(await page.getByTestId("conf-changes-conflict-banner").isVisible());
    assert.match(await page.getByTestId("conf-changes-conflict-banner").textContent(), /1 pending change/);

    await page.getByTestId("conf-changes-save-preserved").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    assert.deepEqual(savedCardNotesA, ["debounced note before room switch"]);
    assert.equal(serverMarksA.cards["card-camp"].note, "debounced note before room switch");
  } finally {
    await ctxA.close();
  }

  // Variant B: type card note -> blur -> PATCH receives 409 with final:true (new revision, same card ID)
  // -> rejected note + conflict banner remain visible (NOT cleared to "") and Save preserved changes persists it.
  let serverMarksB = { cards: {}, questions: {} };
  const savedCardNotesB = [];
  let patchCountB = 0;

  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxB.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxB.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeModelChanges(serverMarksB), final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        patchCountB += 1;
        const body = JSON.parse(req.postData() || "{}");
        if (patchCountB === 1 && body.cardId === "card-camp" && body.note === "rejected on final true 409") {
          const updated = makeModelChanges({ cards: {}, questions: {} });
          updated.generatedAt = "2026-12-27T06:55:00.000Z";
          updated.cards[0].change = "Regenerated proposal on final true 409.";
          updated.cards[0].fingerprint = "fp-card-camp-final-true-409";
          return route.fulfill({
            status: 409,
            json: {
              ok: false,
              error: "Cards changed after you loaded them.",
              changes: { ...updated, final: true },
            },
          });
        }
        if (body.cardId === "card-camp" && "note" in body) {
          savedCardNotesB.push(body.note);
        }
        serverMarksB = applyServerPatch(serverMarksB, body);
        return route.fulfill({ json: { ok: true, marks: serverMarksB } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    await campNote.waitFor();

    await campNote.fill("rejected on final true 409");
    await campNote.blur();

    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"]')?.textContent?.includes("Regenerated proposal on final true 409."));
    assert.equal(await campNote.inputValue(), "rejected on final true 409", "rejected note must NOT be cleared on final:true 409");
    assert.ok(await page.getByTestId("conf-changes-conflict-banner").isVisible());
    assert.match(await page.getByTestId("conf-changes-conflict-banner").textContent(), /1 pending change/);
    assert.match(await page.getByTestId("conf-changes-save-status").textContent(), /Cards updated — review and save your draft/);

    await page.getByTestId("conf-changes-save-preserved").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    assert.deepEqual(savedCardNotesB, ["rejected on final true 409"]);
    assert.equal(serverMarksB.cards["card-camp"].note, "rejected on final true 409");
  } finally {
    await ctxB.close();
  }
});

test("Conf55 M2: POST /changes/generate returning 200 final:false automatically polls until final:true", { timeout: 60_000 }, async () => {
  let getCount = 0;
  let postCount = 0;

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        getCount += 1;
        if (getCount === 1) {
          return route.fulfill({
            json: { ok: true, generating: false, needsGenerate: true, changes: { ...makeFallbackChanges(), final: false } },
          });
        }
        if (getCount === 2) {
          return route.fulfill({
            json: { ok: true, generating: true, changes: { ...makeFallbackChanges(), final: false } },
          });
        }
        return route.fulfill({
          json: { ok: true, generating: false, changes: { ...makeModelChanges(), final: true } },
        });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/generate` && req.method() === "POST") {
        postCount += 1;
        // Simulate superseded generation returning HTTP 200 with final: false.
        return route.fulfill({
          status: 200,
          json: { ok: true, changes: { ...makeFallbackChanges(), final: false } },
        });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("conf-changes-updating").waitFor();

    // Must automatically poll GET /changes until final: true model cards arrive and exit Making cards.
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-view"]')?.getAttribute("data-source") === "model");
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-change-card"]').length === 4);
    assert.equal(postCount, 1, "must not spam POST /changes/generate after 200 final:false");
    assert.ok(getCount >= 3, `expected automatic polling GET /changes until final: true, got ${getCount}`);
    assert.equal(await page.getByTestId("conf-changes-updating").count(), 0);
  } finally {
    await ctx.close();
  }
});

test("Conf58 H1: orphaned rejected note stays recoverable in conflict banner when regeneration removes its card", { timeout: 60_000 }, async () => {
  let getCount = 0;
  let patchCount = 0;
  const serverMarks = { cards: {}, questions: {} };

  const withoutCamp = () => {
    const next = makeModelChanges({ cards: {}, questions: {} });
    next.generatedAt = "2026-12-27T07:05:00.000Z";
    next.cards = next.cards.filter(c => c.id !== "card-camp");
    return { ...next, final: true };
  };

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        getCount += 1;
        if (getCount === 1) {
          return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeModelChanges(serverMarks), final: true } } });
        }
        return route.fulfill({ json: { ok: true, generating: false, changes: withoutCamp() } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        patchCount += 1;
        const body = JSON.parse(req.postData() || "{}");
        if (patchCount === 1 && body.cardId === "card-camp" && body.note === "keep this orphaned camp note") {
          return route.fulfill({
            status: 409,
            json: {
              ok: false,
              error: "Cards changed after you loaded them.",
              changes: withoutCamp(),
            },
          });
        }
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    await campNote.waitFor();

    // Type note without blurring, then switch to Room so unmount drains the debounced PATCH into a 409.
    await campNote.fill("keep this orphaned camp note");
    await page.getByTestId("conf-view-room").click();
    await page.getByTestId("conf-lineup").waitFor();
    assert.equal(await page.getByTestId("conf-changes-view").count(), 0);

    // Reopen What's changing where regeneration removed card-camp.
    await page.getByTestId("conf-view-changes").click();
    await page.getByTestId("conf-changes-view").waitFor();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-change-card"]').length === 3);
    assert.equal(patchCount, 1, "expected unmount cleanup to drain the debounced PATCH");
    assert.equal(await page.locator('[data-card-id="card-camp"]').count(), 0, "card-camp should be removed after regeneration");

    // Conflict banner and orphaned note text must remain visible and recoverable; Save preserved changes hidden.
    const banner = page.getByTestId("conf-changes-conflict-banner");
    await banner.waitFor();
    assert.ok(await banner.isVisible());
    assert.match(await banner.textContent(), /1 pending change/);
    const orphanedList = page.getByTestId("conf-changes-orphaned-drafts");
    assert.ok(await orphanedList.isVisible());
    assert.match(await orphanedList.textContent(), /keep this orphaned camp note/);
    assert.equal(await page.getByTestId("conf-changes-save-preserved").count(), 0, "hide Save preserved changes when 0 applicable drafts");
    assert.ok(await page.getByTestId("conf-changes-discard-preserved").isVisible());

    // Clicking Discard clears the orphaned draft and banner.
    await page.getByTestId("conf-changes-discard-preserved").click();
    assert.equal(await page.getByTestId("conf-changes-conflict-banner").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-orphaned-drafts").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-save-status").count(), 0);
  } finally {
    await ctx.close();
  }
});

test("Conf61 H1: tabbing out of unchanged preserved card note or room note sends no PATCH", { timeout: 60_000 }, async () => {
  let releaseEdit1;
  const edit1Started = new Promise(resolve => { releaseEdit1 = resolve; });
  let finishEdit1;
  const edit1Gate = new Promise(resolve => { finishEdit1 = resolve; });
  const patches = [];
  let serverMarks = { cards: {}, questions: {} };

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeModelChanges(serverMarks), final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        patches.push(body);
        if (patches.length === 1 && body.note === "trigger v4 409") {
          releaseEdit1();
          await edit1Gate;
          const updated = makeModelChanges({ cards: {}, questions: {} });
          updated.generatedAt = "2026-12-27T07:10:00.000Z";
          updated.cards[0].change = "Regenerated camp proposal v4.";
          updated.cards[0].fingerprint = "fp-card-camp-v4";
          return route.fulfill({
            status: 409,
            json: {
              ok: false,
              error: "Cards changed after you loaded them.",
              changes: { ...updated, final: true },
            },
          });
        }
        serverMarks = applyServerPatch(serverMarks, body);
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    const roomNote = page.getByTestId("conf-changes-room-note");
    await campNote.waitFor();

    // Queue a card note + room note draft while PATCH 1 hits 409 returning fp-card-camp-v4.
    await campNote.fill("trigger v4 409");
    await campNote.blur();
    await edit1Started;
    await roomNote.fill("preserved room note draft");
    finishEdit1();

    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"]')?.textContent?.includes("Regenerated camp proposal v4."));
    assert.equal(patches.length, 1);
    assert.equal(await campNote.inputValue(), "trigger v4 409");
    assert.equal(await roomNote.inputValue(), "preserved room note draft");
    assert.ok(await page.getByTestId("conf-changes-conflict-banner").isVisible());
    assert.match(await page.getByTestId("conf-changes-conflict-banner").textContent(), /2 pending changes/);

    // Focus and Tab out of BOTH unchanged conflict drafts -> NO PATCH may be sent.
    await campNote.focus();
    await page.keyboard.press("Tab");
    await roomNote.focus();
    await page.keyboard.press("Tab");
    await page.waitForTimeout(550);
    assert.equal(patches.length, 1, "tabbing out of unchanged preserved drafts must NOT send PATCHes");
    assert.ok(await page.getByTestId("conf-changes-conflict-banner").isVisible());
    assert.match(await page.getByTestId("conf-changes-conflict-banner").textContent(), /2 pending changes/);
    assert.equal(serverMarks.cards["card-camp"]?.note, undefined);
    assert.equal(serverMarks.roomNote, undefined);

    // Explicitly clicking Save preserved changes persists both against fp-card-camp-v4.
    await page.getByTestId("conf-changes-save-preserved").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    assert.equal(await page.getByTestId("conf-changes-conflict-banner").count(), 0);
    assert.equal(serverMarks.cards["card-camp"]?.note, "trigger v4 409");
    assert.equal(serverMarks.roomNote, "preserved room note draft");
    const campPatch = patches.slice(1).find(p => p.cardId === "card-camp");
    assert.equal(campPatch?.fingerprint, "fp-card-camp-v4");
  } finally {
    await ctx.close();
  }
});

test("Conf61 M2: removed question choice is orphaned in conflict banner and never submitted", { timeout: 60_000 }, async () => {
  const patches = [];
  const serverMarks = { cards: {}, questions: {} };

  const withChangedChoices = () => {
    const next = makeModelChanges({ cards: {}, questions: {} });
    next.generatedAt = "2026-12-27T07:15:00.000Z";
    next.questions = next.questions.map(q => q.id === "q-floors"
      ? { ...q, choices: ["Six floors", "Twelve floors"] }
      : q);
    return { ...next, final: true };
  };

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeModelChanges(serverMarks), final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        patches.push(body);
        if (patches.length === 1 && body.questionId === "q-floors" && body.choice === "Ten floors") {
          return route.fulfill({
            status: 409,
            json: {
              ok: false,
              error: "Cards changed after you loaded them.",
              changes: withChangedChoices(),
            },
          });
        }
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const qFloors = page.locator('[data-question-id="q-floors"]');
    await qFloors.waitFor();

    // Select "Ten floors"; server returns 409 with q-floors still present but options replaced.
    await qFloors.getByRole("button", { name: "Ten floors" }).click();
    await page.waitForFunction(() => document.querySelector('[data-question-id="q-floors"]')?.textContent?.includes("Six floors"));

    // Old choice must appear in conf-changes-orphaned-drafts, not be selected, and hide Save preserved changes.
    const banner = page.getByTestId("conf-changes-conflict-banner");
    await banner.waitFor();
    assert.ok(await banner.isVisible());
    assert.match(await banner.textContent(), /1 pending change/);
    const orphanedList = page.getByTestId("conf-changes-orphaned-drafts");
    assert.ok(await orphanedList.isVisible());
    assert.match(await orphanedList.textContent(), /option removed/i);
    assert.match(await orphanedList.textContent(), /Ten floors/);
    assert.equal(await page.getByTestId("conf-changes-save-preserved").count(), 0, "hide Save preserved changes when only orphaned choice remains");
    assert.ok(await page.getByTestId("conf-changes-discard-preserved").isVisible());
    assert.equal(patches.length, 1);

    // Clicking Discard clears the orphaned choice and banner.
    await page.getByTestId("conf-changes-discard-preserved").click();
    assert.equal(await page.getByTestId("conf-changes-conflict-banner").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-orphaned-drafts").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-save-status").count(), 0);
  } finally {
    await ctx.close();
  }
});

test("Conf64 H1: preserve unsaved note on transient 503 save failure after switching to Room (in-flight and unmount-drained)", { timeout: 60_000 }, async () => {
  // Variant A: type note -> blur (PATCH pending in-flight) -> switch to Room -> server returns 503
  // -> reopen What's changing -> note preserved, recovery banner visible, blur sends no PATCH,
  // Save preserved changes persists it on subsequent 200.
  let releaseInFlight;
  const inFlightStarted = new Promise(resolve => { releaseInFlight = resolve; });
  let finishInFlight;
  const inFlightGate = new Promise(resolve => { finishInFlight = resolve; });
  let serverMarksA = { cards: {}, questions: {} };
  const patchesA = [];

  const ctxA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxA.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxA.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeModelChanges(serverMarksA), final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        patchesA.push(body);
        if (patchesA.length === 1) {
          releaseInFlight();
          await inFlightGate;
          return route.fulfill({ status: 503, json: { ok: false, error: "Temporarily unavailable" } });
        }
        serverMarksA = applyServerPatch(serverMarksA, body);
        return route.fulfill({ json: { ok: true, marks: serverMarksA } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    await campNote.waitFor();

    await campNote.fill("in-flight note surviving 503");
    await campNote.blur();
    await inFlightStarted;

    // Switch to Room while the PATCH is still pending, then let it fail with 503.
    await page.getByTestId("conf-view-room").click();
    await page.getByTestId("conf-lineup").waitFor();
    finishInFlight();
    await page.waitForTimeout(100);

    // Reopen What's changing -> note and recovery banner must be restored.
    await page.getByTestId("conf-view-changes").click();
    const restoredNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    await restoredNote.waitFor();
    assert.equal(patchesA.length, 1);
    assert.equal(await restoredNote.inputValue(), "in-flight note surviving 503");
    const banner = page.getByTestId("conf-changes-conflict-banner");
    assert.ok(await banner.isVisible());
    assert.match(await banner.textContent(), /1 pending change/);
    assert.ok(await page.getByTestId("conf-changes-save-preserved").isVisible());
    assert.ok(await page.getByTestId("conf-changes-discard-preserved").isVisible());

    // Blur-autosave stays off for unreviewed preserved drafts.
    await restoredNote.focus();
    await page.keyboard.press("Tab");
    await page.waitForTimeout(550);
    assert.equal(patchesA.length, 1, "tabbing out of preserved 503 draft must NOT auto-PATCH");

    // Clicking Save preserved changes persists it on subsequent 200.
    await page.getByTestId("conf-changes-save-preserved").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    assert.equal(await page.getByTestId("conf-changes-conflict-banner").count(), 0);
    assert.equal(serverMarksA.cards["card-camp"]?.note, "in-flight note surviving 503");
    assert.equal(patchesA.length, 2);
  } finally {
    await ctxA.close();
  }

  // Variant B: type note (do NOT blur) -> switch to Room before 400ms debounce -> drained PATCH returns 503
  // -> reopen What's changing -> note preserved, recovery banner visible, Save preserved changes persists on 200.
  let serverMarksB = { cards: {}, questions: {} };
  const patchesB = [];

  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxB.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxB.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeModelChanges(serverMarksB), final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        patchesB.push(body);
        if (patchesB.length === 1) {
          return route.fulfill({ status: 503, json: { ok: false, error: "Temporarily unavailable" } });
        }
        serverMarksB = applyServerPatch(serverMarksB, body);
        return route.fulfill({ json: { ok: true, marks: serverMarksB } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    await campNote.waitFor();

    await campNote.fill("drained note surviving 503");
    await page.getByTestId("conf-view-room").click();
    await page.getByTestId("conf-lineup").waitFor();

    await page.getByTestId("conf-view-changes").click();
    const restoredNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    await restoredNote.waitFor();
    assert.equal(patchesB.length, 1, "expected unmount cleanup to drain debounced PATCH");
    assert.equal(await restoredNote.inputValue(), "drained note surviving 503");
    assert.ok(await page.getByTestId("conf-changes-conflict-banner").isVisible());
    assert.match(await page.getByTestId("conf-changes-conflict-banner").textContent(), /1 pending change/);

    await page.getByTestId("conf-changes-save-preserved").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    assert.equal(await page.getByTestId("conf-changes-conflict-banner").count(), 0);
    assert.equal(serverMarksB.cards["card-camp"]?.note, "drained note surviving 503");
    assert.equal(patchesB.length, 2);
  } finally {
    await ctxB.close();
  }
});

test("Conf68 H1: preserve unsaved note when PATCH returns 503 BEFORE switching to Room", { timeout: 60_000 }, async () => {
  let serverMarks = { cards: {}, questions: {} };
  const patches = [];
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeModelChanges(serverMarks), final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        patches.push(body);
        if (patches.length === 1) {
          return route.fulfill({ status: 503, json: { ok: false, error: "Temporarily unavailable" } });
        }
        serverMarks = applyServerPatch(serverMarks, body);
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    await campNote.waitFor();

    // Mounted PATCH returns 503 and displays Save failed while still in What's changing.
    await campNote.fill("mounted 503 note");
    await campNote.blur();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.includes("Save failed:"));
    assert.equal(patches.length, 1);

    // Switch to Room, then reopen What's changing.
    await page.getByTestId("conf-view-room").click();
    await page.getByTestId("conf-lineup").waitFor();
    await page.getByTestId("conf-view-changes").click();

    const restoredNote = page.locator('[data-card-id="card-camp"]').getByTestId("conf-card-note");
    await restoredNote.waitFor();
    assert.equal(await restoredNote.inputValue(), "mounted 503 note");
    const banner = page.getByTestId("conf-changes-conflict-banner");
    assert.ok(await banner.isVisible());
    assert.match(await banner.textContent(), /1 pending change/);
    assert.ok(await page.getByTestId("conf-changes-save-preserved").isVisible());
    assert.ok(await page.getByTestId("conf-changes-discard-preserved").isVisible());

    // Blurring a restored draft must not auto-PATCH.
    await restoredNote.focus();
    await page.keyboard.press("Tab");
    await page.waitForTimeout(550);
    assert.equal(patches.length, 1, "tabbing out of restored mounted-503 draft must NOT auto-PATCH");

    // Save preserved changes persists it on subsequent 200.
    await page.getByTestId("conf-changes-save-preserved").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    assert.equal(await page.getByTestId("conf-changes-conflict-banner").count(), 0);
    assert.equal(serverMarks.cards["card-camp"]?.note, "mounted 503 note");
    assert.equal(patches.length, 2);
  } finally {
    await ctx.close();
  }
});

test("Conf68 M2: empty room shows honest empty state and does not POST /changes/generate", { timeout: 60_000 }, async () => {
  const emptyRoom = {
    ...makeRoom(),
    slate: "",
    docs: [],
    rounds: [],
  };
  let generateCalls = 0;
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = emptyRoom;
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "idle" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: emptyRoom } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({
          json: {
            ok: true,
            generating: false,
            needsGenerate: false,
            changes: {
              ...makeFallbackChanges(),
              cards: [],
              questions: [],
              final: true,
            },
          },
        });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/generate`) {
        generateCalls += 1;
        return route.fulfill({ status: 500, json: { ok: false, error: "must not generate on empty room" } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("conf-changes-empty").waitFor();
    assert.match(await page.getByTestId("conf-changes-empty").textContent(), /Nothing to compare yet/);
    assert.equal(await page.getByTestId("conf-changes-fallback").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-retry").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-room-note").count(), 0);
    await page.waitForTimeout(300);
    assert.equal(generateCalls, 0, "empty room must never POST /changes/generate");
  } finally {
    await ctx.close();
  }
});

test("Conf72 H1: preserve unsaved room note and orphaned card note when Retry applies regenerated cards", { timeout: 60_000 }, async () => {
  // Sub-case A: fallback cards load -> room note PATCH fails 503 -> Retry -> regenerated cards arrive
  // -> room note preserved with recovery banner -> Save preserved changes persists on 200.
  let serverMarks = { cards: {}, questions: {} };
  const patches = [];
  let generateCalls = 0;
  const ctxA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxA.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxA.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeFallbackChanges(serverMarks), final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/generate` && req.method() === "POST") {
        generateCalls += 1;
        return route.fulfill({ json: { ok: true, changes: { ...makeModelChanges(serverMarks), final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        patches.push(body);
        if (patches.length === 1) {
          return route.fulfill({ status: 503, json: { ok: false, error: "Temporarily unavailable" } });
        }
        serverMarks = applyServerPatch(serverMarks, body);
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("conf-changes-fallback").waitFor();

    const roomNote = page.getByTestId("conf-changes-room-note");
    await roomNote.fill("fallback room note surviving Retry after 503");
    await roomNote.blur();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.includes("Save failed:"));
    assert.equal(patches.length, 1);

    await page.getByTestId("conf-changes-retry").click();
    await page.locator('[data-card-id="card-camp"]').waitFor();
    assert.equal(generateCalls, 1);
    assert.equal(await page.getByTestId("conf-changes-fallback").count(), 0);

    // Unsaved room note must survive regeneration with the recovery banner visible.
    assert.equal(await page.getByTestId("conf-changes-room-note").inputValue(), "fallback room note surviving Retry after 503");
    const banner = page.getByTestId("conf-changes-conflict-banner");
    assert.ok(await banner.isVisible());
    assert.match(await banner.textContent(), /1 pending change/);
    assert.ok(await page.getByTestId("conf-changes-save-preserved").isVisible());
    assert.ok(await page.getByTestId("conf-changes-discard-preserved").isVisible());

    // Blurring the preserved draft must NOT auto-PATCH.
    await page.getByTestId("conf-changes-room-note").focus();
    await page.keyboard.press("Tab");
    await page.waitForTimeout(550);
    assert.equal(patches.length, 1, "blurring preserved room note after Retry must NOT auto-PATCH");

    // Clicking Save preserved changes persists on 200 and clears the banner.
    await page.getByTestId("conf-changes-save-preserved").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    assert.equal(await page.getByTestId("conf-changes-conflict-banner").count(), 0);
    assert.equal(serverMarks.roomNote, "fallback room note surviving Retry after 503");
    assert.equal(patches.length, 2);
  } finally {
    await ctxA.close();
  }

  // Sub-case B: failed fallback card note (orphaned after Retry) + pending debounced room note
  // (harvested before timer fires) are both preserved when Retry applies regenerated cards.
  let serverMarksB = { cards: {}, questions: {} };
  const patchesB = [];
  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxB.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxB.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeFallbackChanges(serverMarksB), final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/generate` && req.method() === "POST") {
        return route.fulfill({ json: { ok: true, changes: { ...makeModelChanges(serverMarksB), final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        patchesB.push(body);
        if (body.cardId === "slate-1") {
          return route.fulfill({ status: 503, json: { ok: false, error: "Temporarily unavailable" } });
        }
        serverMarksB = applyServerPatch(serverMarksB, body);
        return route.fulfill({ json: { ok: true, marks: serverMarksB } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("conf-changes-fallback").waitFor();

    // 1. Enter a note on fallback card slate-1 and let PATCH fail with 503.
    const slateNote = page.locator('[data-card-id="slate-1"]').getByTestId("conf-card-note");
    await slateNote.fill("orphaned fallback card note");
    await slateNote.blur();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.includes("Save failed:"));
    assert.equal(patchesB.length, 1);

    // 2. Type a room note (debounced timer still pending) and trigger Retry without blurring.
    const roomNote = page.getByTestId("conf-changes-room-note");
    await roomNote.fill("pending debounced room note");
    await page.evaluate(() => document.querySelector('[data-testid="conf-changes-retry"]')?.click());

    await page.locator('[data-card-id="card-camp"]').waitFor();
    assert.equal(patchesB.length, 1, "pending debounce timer should be cancelled and harvested, not lost");
    assert.equal(await page.getByTestId("conf-changes-room-note").inputValue(), "pending debounced room note");
    const banner = page.getByTestId("conf-changes-conflict-banner");
    assert.ok(await banner.isVisible());
    assert.match(await banner.textContent(), /2 pending changes/);
    assert.match(await page.getByTestId("conf-changes-orphaned-drafts").textContent(), /orphaned fallback card note/);

    // Save preserved changes persists the applicable room note while keeping the orphaned card draft.
    await page.getByTestId("conf-changes-save-preserved").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-conflict-banner"]')?.textContent?.includes("1 pending change"));
    assert.equal(serverMarksB.roomNote, "pending debounced room note");
    assert.match(await page.getByTestId("conf-changes-orphaned-drafts").textContent(), /orphaned fallback card note/);
    assert.equal(await page.getByTestId("conf-changes-save-preserved").count(), 0);
  } finally {
    await ctxB.close();
  }
});

test("Conf76 H1: Discard clears only conflict banner drafts and preserves separate failed room note", { timeout: 60_000 }, async () => {
  let serverMarks = { cards: {}, questions: {} };
  const patches = [];
  let failRoomNoteOnce = true;
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeFallbackChanges(serverMarks), final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/generate` && req.method() === "POST") {
        return route.fulfill({ json: { ok: true, changes: { ...makeModelChanges(serverMarks), final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        patches.push(body);
        if (body.cardId === "slate-1") {
          return route.fulfill({ status: 503, json: { ok: false, error: "Card service busy" } });
        }
        if ("roomNote" in body && failRoomNoteOnce) {
          failRoomNoteOnce = false;
          return route.fulfill({ status: 503, json: { ok: false, error: "Room note save failed" } });
        }
        serverMarks = applyServerPatch(serverMarks, body);
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("conf-changes-fallback").waitFor();

    // 1. Fail a fallback card note, then Retry so the regenerated cards show the orphaned draft in the banner.
    const slateNote = page.locator('[data-card-id="slate-1"]').getByTestId("conf-card-note");
    await slateNote.fill("orphaned draft to discard");
    await slateNote.blur();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.includes("Save failed:"));

    await page.getByTestId("conf-changes-retry").click();
    await page.locator('[data-card-id="card-camp"]').waitFor();
    assert.match(await page.getByTestId("conf-changes-orphaned-drafts").textContent(), /orphaned draft to discard/);

    // 2. Type a separate room note whose PATCH returns 503.
    const roomNote = page.getByTestId("conf-changes-room-note");
    await roomNote.fill("keep my failed room note");
    await roomNote.blur();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.includes("Save failed: Room note save failed"));

    // 3. Click Discard on the conflict banner: clears banner + orphaned draft, keeps failed room note & error state.
    await page.getByTestId("conf-changes-discard-preserved").click();
    assert.equal(await page.getByTestId("conf-changes-conflict-banner").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-orphaned-drafts").count(), 0);
    assert.equal(await roomNote.inputValue(), "keep my failed room note");
    assert.match(await page.getByTestId("conf-changes-save-status").textContent(), /Save failed: Room note save failed/);

    // 4. Retrying/blurring the room note persists on 200.
    const patchesBeforeRetry = patches.length;
    await roomNote.focus();
    await roomNote.blur();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.trim() === "Saved");
    assert.equal(patches.length, patchesBeforeRetry + 1);
    assert.equal(serverMarks.roomNote, "keep my failed room note");
    assert.equal(await roomNote.inputValue(), "keep my failed room note");
  } finally {
    await ctx.close();
  }
});

test("Conf80 H1: Discard stays disabled while second preserved save is in flight after first 503", { timeout: 60_000 }, async () => {
  let serverMarks = { cards: {}, questions: {} };
  let phase = "setup";
  let releaseSecondPatch;
  const secondPatchGate = new Promise(resolve => { releaseSecondPatch = resolve; });
  let markSecondPatchStarted;
  const secondPatchStarted = new Promise(resolve => { markSecondPatchStarted = resolve; });
  let savePreservedCalls = 0;

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = makeRoom();
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: makeRoom() } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, generating: false, changes: { ...makeModelChanges(serverMarks), final: true } } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && req.method() === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        if (phase === "setup") {
          if ("roomNote" in body) {
            return route.fulfill({ status: 503, json: { ok: false, error: "Room note unavailable" } });
          }
          if (body.cardId === "card-camp") {
            const updated = makeModelChanges(serverMarks);
            updated.cards[0].change = "Updated proposal after regeneration.";
            updated.cards[0].fingerprint = "fp-card-camp-v2";
            return route.fulfill({
              status: 409,
              json: { ok: false, error: "Cards changed after you loaded them.", changes: updated },
            });
          }
        }
        savePreservedCalls += 1;
        if ("roomNote" in body) {
          return route.fulfill({ status: 503, json: { ok: false, error: "First save failed" } });
        }
        if (body.cardId === "card-camp") {
          markSecondPatchStarted();
          await secondPatchGate;
          serverMarks = applyServerPatch(serverMarks, body);
          return route.fulfill({ json: { ok: true, marks: serverMarks } });
        }
        serverMarks = applyServerPatch(serverMarks, body);
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campCard = page.locator('[data-card-id="card-camp"]');
    const roomNote = page.getByTestId("conf-changes-room-note");
    await campCard.waitFor();

    // Create two preserved applicable drafts: room-note (failed 503) + card-mark:card-camp (409).
    await roomNote.fill("failed room note draft");
    await roomNote.blur();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.includes("Room note unavailable"));

    await campCard.getByTestId("conf-mark-keep").click();
    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"]')?.textContent?.includes("Updated proposal after regeneration."));
    const banner = page.getByTestId("conf-changes-conflict-banner");
    assert.match(await banner.textContent(), /2 pending changes/);

    // Now click Save preserved changes: room-note returns 503 immediately while card-mark stays held open.
    phase = "saving-preserved";
    await page.getByTestId("conf-changes-save-preserved").click();
    await secondPatchStarted;
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.includes("First save failed"));

    // Discard and Save preserved changes must stay disabled while the second PATCH is still in flight.
    assert.equal(await page.getByTestId("conf-changes-discard-preserved").isDisabled(), true);
    assert.equal(await page.getByTestId("conf-changes-save-preserved").isDisabled(), true);
    assert.equal(savePreservedCalls, 2);

    // Let the second PATCH succeed with 200.
    releaseSecondPatch();
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="conf-changes-discard-preserved"]');
      return btn && !btn.disabled;
    });

    // Saved mark stays pressed, status is not stuck at "Saving…", and only the failed draft remains.
    assert.equal(await campCard.getByTestId("conf-mark-keep").getAttribute("aria-pressed"), "true");
    assert.equal(serverMarks.cards["card-camp"]?.mark, "keep");
    const statusAfterSettle = (await page.getByTestId("conf-changes-save-status").textContent()) ?? "";
    assert.doesNotMatch(statusAfterSettle, /Saving/);
    assert.match(statusAfterSettle, /First save failed/);
    assert.match(await banner.textContent(), /1 pending change/);

    // Clicking Discard drops only the remaining failed room note and preserves the saved Keep mark.
    await page.getByTestId("conf-changes-discard-preserved").click();
    assert.equal(await page.getByTestId("conf-changes-conflict-banner").count(), 0);
    assert.equal(await roomNote.inputValue(), "");
    assert.equal(await campCard.getByTestId("conf-mark-keep").getAttribute("aria-pressed"), "true");
    assert.equal(serverMarks.cards["card-camp"]?.mark, "keep");
    assert.equal(await page.getByTestId("conf-changes-save-status").count(), 0);
  } finally {
    await ctx.close();
  }
});

test("Conf92 M1: adding a doc from Context drawer refreshes What's changing, disables marking while reloading, and avoids stale 409", { timeout: 60_000 }, async () => {
  let room = makeRoom();
  let serverMarks = { cards: {}, questions: {} };
  let docSaved = false;
  let getCalls = 0;
  let generateCalls = 0;
  const patchStatuses = [];
  const patchBodies = [];

  let releaseRefreshGet;
  const refreshGetGate = new Promise(resolve => { releaseRefreshGet = resolve; });
  let markRefreshGetStarted;
  const refreshGetStarted = new Promise(resolve => { markRefreshGetStarted = resolve; });

  let releaseGenerate;
  const generateGate = new Promise(resolve => { releaseGenerate = resolve; });
  let markGenerateStarted;
  const generateStarted = new Promise(resolve => { markGenerateStarted = resolve; });

  const makeInitialChanges = () => ({
    ...makeModelChanges(serverMarks),
    sourceRevision: "rev-initial",
    final: true,
  });
  const makeDocUpdatedChanges = () => {
    const next = makeModelChanges(serverMarks);
    next.generatedAt = "2026-12-26T22:20:00.000Z";
    next.sourceRevision = "rev-with-doc";
    next.cards[0].change = "Camp opens on night one with lantern blueprint from the new doc.";
    next.cards[0].fingerprint = "fp-card-camp-doc-v2";
    next.final = true;
    return next;
  };

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      const path = url.pathname;
      const method = req.method();

      if (path === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (path === "/__vibesquad/conference/rooms" && method === "GET") {
        const { rounds, ...rest } = room;
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}` && method === "GET") {
        return route.fulfill({ json: { ok: true, room } });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/docs` && method === "POST") {
        const body = JSON.parse(req.postData() || "{}");
        const doc = {
          id: "doc-lantern-1",
          name: body.name,
          text: body.text,
          chars: String(body.text ?? "").length,
          addedAt: "2026-12-26T22:18:00.000Z",
          enabled: true,
          pinned: false,
          sentInRound: null,
        };
        room = { ...room, docs: [...room.docs, doc] };
        docSaved = true;
        return route.fulfill({ json: { ok: true, room, doc } });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes` && method === "GET") {
        getCalls += 1;
        if (!docSaved) {
          return route.fulfill({ json: { ok: true, generating: false, needsGenerate: false, changes: makeInitialChanges() } });
        }
        markRefreshGetStarted();
        await refreshGetGate;
        return route.fulfill({
          json: {
            ok: true,
            generating: false,
            needsGenerate: true,
            changes: { ...makeFallbackChanges(serverMarks), sourceRevision: "rev-with-doc", final: false },
          },
        });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/generate` && method === "POST") {
        generateCalls += 1;
        markGenerateStarted();
        await generateGate;
        return route.fulfill({ json: { ok: true, changes: makeDocUpdatedChanges() } });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && method === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        patchBodies.push(body);
        if (!docSaved) {
          patchStatuses.push(503);
          return route.fulfill({ status: 503, json: { ok: false, error: "Temporary save failure" } });
        }
        if (body.fingerprint !== "fp-card-camp-doc-v2") {
          patchStatuses.push(409);
          return route.fulfill({ status: 409, json: { ok: false, error: "Cards changed after you loaded them.", changes: makeDocUpdatedChanges() } });
        }
        serverMarks = applyServerPatch(serverMarks, body);
        patchStatuses.push(200);
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campCard = page.locator('[data-card-id="card-camp"]');
    await campCard.getByTestId("conf-mark-keep").waitFor();
    assert.equal(getCalls, 1);
    assert.equal(generateCalls, 0);

    // Type an unsaved note draft; make its initial PATCH fail with 503 so it remains an unsaved draft when the doc is saved.
    await campCard.getByTestId("conf-card-note").fill("unsaved draft before doc");

    // Open Context drawer (blurs the note, firing the 503 PATCH) and save a new document while What's changing stays mounted.
    await page.getByTestId("conf-context-toggle").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.includes("Save failed"));
    await page.getByLabel("Document name").fill("Lantern Blueprint.md");
    await page.getByLabel("Document text").fill("Night one camp includes the brass lantern blueprint.");
    await page.getByRole("button", { name: "Add doc" }).click();

    // Immediately refreshes GET /changes and locks marking while reloading.
    await refreshGetStarted;
    await page.getByTestId("conf-changes-updating").waitFor();
    assert.equal(await campCard.getByTestId("conf-mark-keep").count(), 0, "Keep hidden/disabled while reloading after doc save");
    assert.equal(await campCard.getByTestId("conf-mark-talk").count(), 0);
    assert.equal(await campCard.getByTestId("conf-mark-cut").count(), 0);
    assert.equal(await campCard.getByTestId("conf-card-note").count(), 0);
    assert.equal(await page.getByTestId("conf-question-answer").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-room-note").count(), 0);

    // Let GET /changes return needsGenerate: true; browser must auto-trigger POST /changes/generate.
    releaseRefreshGet();
    await generateStarted;
    assert.equal(getCalls, 2);
    assert.equal(generateCalls, 1);
    assert.equal(await campCard.getByTestId("conf-mark-keep").count(), 0, "Keep stays read-only while regenerating");

    // Complete regeneration and verify fresh cards appear, marking unlocks, and Keep succeeds with 200 (no 409).
    releaseGenerate();
    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"]')?.textContent?.includes("lantern blueprint from the new doc"));
    await campCard.getByTestId("conf-mark-keep").waitFor();
    assert.equal(await page.getByTestId("conf-changes-updating").count(), 0);
    // Unsaved draft note entered before the doc save is preserved cleanly in the conflict banner.
    assert.equal(await campCard.getByTestId("conf-card-note").inputValue(), "unsaved draft before doc");
    assert.equal(await page.getByTestId("conf-changes-conflict-banner").count(), 1);

    await campCard.getByTestId("conf-mark-keep").click();
    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"] [data-testid="conf-mark-keep"]')?.getAttribute("aria-pressed") === "true");
    assert.deepEqual(patchStatuses, [503, 200]);
    assert.equal(patchBodies.at(-1)?.fingerprint, "fp-card-camp-doc-v2");
    assert.equal(serverMarks.cards["card-camp"]?.mark, "keep");
  } finally {
    await ctx.close();
  }
});

test("Conf92 L1: Pin a hit is disabled in What's changing and clears pin mode on switch from Room", { timeout: 60_000 }, async () => {
  const state = {
    room: makeRoom(),
    mode: "model",
    marks: { cards: {}, questions: {} },
    needsGenerateOnce: false,
    generateDelayMs: 0,
    getCalls: 0,
    generateCalls: 0,
    patchBodies: [],
    graduateBodies: [],
  };
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "classic");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await setupRoutes(page, state);
    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });

    const pinBtn = page.getByTestId("conf-pin-hit");
    await pinBtn.waitFor();
    assert.equal(await pinBtn.isDisabled(), false);

    // Activate pin mode in Room view.
    await pinBtn.click();
    assert.equal(await pinBtn.getAttribute("aria-pressed"), "true");
    await page.getByTestId("conf-pin-banner").waitFor();

    // Switching to What's changing clears pin mode and disables the button.
    await page.getByTestId("conf-view-changes").click();
    await page.getByTestId("conf-changes-view").waitFor();
    assert.equal(await pinBtn.isDisabled(), true);
    assert.equal(await pinBtn.getAttribute("aria-pressed"), "false");
    assert.equal(await page.getByTestId("conf-pin-banner").count(), 0);

    // Switching back to Room re-enables Pin a hit with pin mode cleared.
    await page.getByTestId("conf-view-room").click();
    await page.getByTestId("conf-lineup").waitFor();
    assert.equal(await pinBtn.isDisabled(), false);
    assert.equal(await pinBtn.getAttribute("aria-pressed"), "false");
  } finally {
    await ctx.close();
  }
});

test("Conf96 M1: failed GET /changes after Context doc save keeps marking locked until Retry succeeds", { timeout: 60_000 }, async () => {
  let room = makeRoom();
  let serverMarks = { cards: {}, questions: {} };
  let docSaved = false;
  let refreshAttempt = 0;
  const patchStatuses = [];

  const makeInitialChanges = () => ({
    ...makeModelChanges(serverMarks),
    sourceRevision: "rev-initial",
    final: true,
  });
  const makeFreshChanges = () => {
    const next = makeModelChanges(serverMarks);
    next.generatedAt = "2026-12-26T22:25:00.000Z";
    next.sourceRevision = "rev-with-doc";
    next.cards[0].change = "Fresh card after Retry succeeded.";
    next.cards[0].fingerprint = "fp-card-camp-doc-retry";
    next.final = true;
    return next;
  };

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const method = req.method();
      if (path === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (path === "/__vibesquad/conference/rooms" && method === "GET") {
        const { rounds, ...rest } = room;
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}` && method === "GET") {
        return route.fulfill({ json: { ok: true, room } });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/docs` && method === "POST") {
        const body = JSON.parse(req.postData() || "{}");
        const doc = {
          id: "doc-m1-retry",
          name: body.name,
          text: body.text,
          chars: String(body.text ?? "").length,
          addedAt: "2026-12-26T22:21:00.000Z",
          enabled: true,
          pinned: false,
          sentInRound: null,
        };
        room = { ...room, docs: [...room.docs, doc] };
        docSaved = true;
        return route.fulfill({ json: { ok: true, room, doc } });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes` && method === "GET") {
        if (!docSaved) {
          return route.fulfill({ json: { ok: true, generating: false, needsGenerate: false, changes: makeInitialChanges() } });
        }
        refreshAttempt += 1;
        if (refreshAttempt === 1) {
          return route.fulfill({ status: 503, json: { ok: false, error: "Temporary changes outage" } });
        }
        return route.fulfill({ json: { ok: true, generating: false, needsGenerate: false, changes: makeFreshChanges() } });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && method === "PATCH") {
        const body = JSON.parse(req.postData() || "{}");
        if (body.fingerprint !== "fp-card-camp-doc-retry") {
          patchStatuses.push(409);
          return route.fulfill({ status: 409, json: { ok: false, error: "Stale card mark", changes: makeFreshChanges() } });
        }
        serverMarks = applyServerPatch(serverMarks, body);
        patchStatuses.push(200);
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campCard = page.locator('[data-card-id="card-camp"]');
    await campCard.getByTestId("conf-mark-keep").waitFor();

    // Save a doc in Context -> GET /changes returns 503.
    await page.getByTestId("conf-context-toggle").click();
    await page.getByLabel("Document name").fill("Outage Note.md");
    await page.getByLabel("Document text").fill("Fresh doc text while GET /changes returns 503.");
    await page.getByRole("button", { name: "Add doc" }).click();

    await page.getByTestId("conf-changes-error").waitFor();
    const errorText = await page.getByTestId("conf-changes-error").innerText();
    assert.match(errorText, /Temporary changes outage/);
    assert.equal(await page.getByTestId("conf-changes-updating").count(), 0, "Making cards must not stay stuck on 503");
    assert.equal(await campCard.getByTestId("conf-mark-keep").count(), 0, "stale Keep control must stay locked/hidden on 503");
    assert.equal(await campCard.getByTestId("conf-mark-talk").count(), 0);
    assert.equal(await campCard.getByTestId("conf-mark-cut").count(), 0);
    assert.equal(await campCard.getByTestId("conf-card-note").count(), 0);
    assert.equal(await page.getByTestId("conf-question-answer").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-room-note").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-retry").count(), 1);
    assert.deepEqual(patchStatuses, []);

    // Retry succeeds -> fresh cards load, marking re-enables, Keep sends fresh fingerprint (200, no 409).
    await page.getByTestId("conf-changes-retry").click();
    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"]')?.textContent?.includes("Fresh card after Retry succeeded."));
    await campCard.getByTestId("conf-mark-keep").waitFor();
    assert.equal(await page.getByTestId("conf-changes-error").count(), 0);
    await campCard.getByTestId("conf-mark-keep").click();
    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"] [data-testid="conf-mark-keep"]')?.getAttribute("aria-pressed") === "true");
    assert.deepEqual(patchStatuses, [200]);
  } finally {
    await ctx.close();
  }
});

test("Conf96 L1: POST /changes/generate HTTP 500 clears Making cards, displays error, and keeps Retry available", { timeout: 60_000 }, async () => {
  const room = makeRoom();
  let generateAttempt = 0;

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const method = req.method();
      if (path === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (path === "/__vibesquad/conference/rooms" && method === "GET") {
        const { rounds, ...rest } = room;
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}` && method === "GET") {
        return route.fulfill({ json: { ok: true, room } });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes` && method === "GET") {
        return route.fulfill({
          json: {
            ok: true,
            generating: false,
            needsGenerate: true,
            changes: { ...makeFallbackChanges(), final: false },
          },
        });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/generate` && method === "POST") {
        generateAttempt += 1;
        if (generateAttempt === 1) {
          return route.fulfill({ status: 500, json: { ok: false, error: "Extractor crashed on server" } });
        }
        return route.fulfill({ json: { ok: true, changes: { ...makeModelChanges(), final: true } } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("conf-changes-error").waitFor();
    assert.equal(await page.getByTestId("conf-changes-updating").count(), 0, "Making cards must clear after HTTP 500");
    assert.match(await page.getByTestId("conf-changes-error").innerText(), /Extractor crashed on server/);
    assert.equal(await page.getByTestId("conf-changes-retry").count(), 1, "Retry button must stay visible after HTTP 500");
    assert.equal(generateAttempt, 1);

    // Retry re-runs extraction and clears the error banner.
    await page.getByTestId("conf-changes-retry").click();
    await page.locator('[data-card-id="card-camp"]').getByTestId("conf-mark-keep").waitFor();
    assert.equal(await page.getByTestId("conf-changes-error").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-updating").count(), 0);
    assert.equal(generateAttempt, 2);
  } finally {
    await ctx.close();
  }
});

test("Conf100 M1: delayed Retry and poll-triggered generate responses are discarded after Context doc save", { timeout: 60_000 }, async () => {
  // Part A: Retry button POST /changes/generate held open while Context doc saves and v2 cards load.
  {
    let room = makeRoom();
    let serverMarks = { cards: {}, questions: {} };
    let docSaved = false;
    let releaseRetry;
    let retryStartedResolve;
    const retryStarted = new Promise(resolve => { retryStartedResolve = resolve; });
    const patchStatuses = [];

    const makeV2 = () => {
      const next = makeModelChanges(serverMarks);
      next.generatedAt = "2026-12-27T09:40:00.000Z";
      next.sourceRevision = "rev-v2-retry";
      next.cards[0].change = "Fresh v2 card after Context save (Retry race).";
      next.cards[0].fingerprint = "fp-card-camp-v2-retry";
      next.final = true;
      return next;
    };
    const makeStaleV1 = () => {
      const stale = makeModelChanges({ cards: {}, questions: {} });
      stale.generatedAt = "2026-12-27T09:30:00.000Z";
      stale.sourceRevision = "rev-v1-retry";
      stale.cards[0].change = "STALE_RETRY_V1_CARD";
      stale.cards[0].fingerprint = "fp-card-camp-stale-v1-retry";
      stale.final = true;
      return stale;
    };

    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      await ctx.addInitScript(() => {
        localStorage.setItem("vs.skin", "on");
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.conf.viewMode", "changes");
      });
      const page = await ctx.newPage();
      page.setDefaultTimeout(8000);
      await page.route("**/api/**", route => {
        const path = new URL(route.request().url()).pathname;
        return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
      });
      await page.route("**/__vibesquad/**", async route => {
        const req = route.request();
        const path = new URL(req.url()).pathname;
        const method = req.method();
        if (path === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
        if (path === "/__vibesquad/conference/rooms" && method === "GET") {
          const { rounds, ...rest } = room;
          return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
        }
        if (path === `/__vibesquad/conference/rooms/${ROOM_ID}` && method === "GET") {
          return route.fulfill({ json: { ok: true, room } });
        }
        if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/docs` && method === "POST") {
          const body = JSON.parse(req.postData() || "{}");
          const doc = {
            id: "doc-m1-retry-race",
            name: body.name,
            text: body.text,
            chars: String(body.text ?? "").length,
            addedAt: "2026-12-27T09:39:00.000Z",
            enabled: true,
            pinned: false,
            sentInRound: null,
          };
          room = { ...room, docs: [...room.docs, doc] };
          docSaved = true;
          return route.fulfill({ json: { ok: true, room, doc } });
        }
        if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes` && method === "GET") {
          if (!docSaved) {
            return route.fulfill({
              json: { ok: true, generating: false, needsGenerate: false, changes: { ...makeFallbackChanges(), final: true } },
            });
          }
          return route.fulfill({
            json: { ok: true, generating: false, needsGenerate: false, changes: makeV2() },
          });
        }
        if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/generate` && method === "POST") {
          retryStartedResolve();
          await new Promise(resolve => { releaseRetry = resolve; });
          try {
            await route.fulfill({ json: { ok: true, changes: makeStaleV1() } });
          } catch {
            // Request may already be aborted by Retry cleanup on source change.
          }
          return;
        }
        if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && method === "PATCH") {
          const body = JSON.parse(req.postData() || "{}");
          if (body.fingerprint !== "fp-card-camp-v2-retry") {
            patchStatuses.push(409);
            return route.fulfill({ status: 409, json: { ok: false, error: "Stale card mark", changes: makeV2() } });
          }
          serverMarks = applyServerPatch(serverMarks, body);
          patchStatuses.push(200);
          return route.fulfill({ json: { ok: true, marks: serverMarks } });
        }
        return route.fulfill({ json: { ok: true } });
      });

      await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("conf-changes-fallback").waitFor();
      await page.getByTestId("conf-changes-retry").click();
      await retryStarted;

      // Save Context doc while Retry POST /changes/generate is in flight.
      await page.getByTestId("conf-context-toggle").click();
      await page.getByLabel("Document name").fill("Retry Race.md");
      await page.getByLabel("Document text").fill("Fresh doc text superseding held Retry.");
      await page.getByRole("button", { name: "Add doc" }).click();

      const campCard = page.locator('[data-card-id="card-camp"]');
      await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"]')?.textContent?.includes("Fresh v2 card after Context save (Retry race)."));
      await campCard.getByTestId("conf-mark-keep").waitFor();

      // Release the delayed stale v1 Retry response and confirm v2 stays intact and enabled.
      releaseRetry();
      await page.waitForTimeout(250);
      assert.match(await campCard.innerText(), /Fresh v2 card after Context save \(Retry race\)\./);
      assert.doesNotMatch(await page.getByTestId("conf-changes-view").innerText(), /STALE_RETRY_V1_CARD/);
      assert.equal(await page.getByTestId("conf-changes-error").count(), 0);
      assert.equal(await page.getByTestId("conf-changes-updating").count(), 0);
      await campCard.getByTestId("conf-mark-keep").click();
      await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"] [data-testid="conf-mark-keep"]')?.getAttribute("aria-pressed") === "true");
      assert.deepEqual(patchStatuses, [200]);
    } finally {
      releaseRetry?.();
      await ctx.close();
    }
  }

  // Part B: Polling-triggered POST /changes/generate (no AbortController) held open while Context doc saves and v2 loads.
  {
    let room = makeRoom();
    let serverMarks = { cards: {}, questions: {} };
    let docSaved = false;
    let pollGetCount = 0;
    let releasePollGen;
    let pollGenStartedResolve;
    const pollGenStarted = new Promise(resolve => { pollGenStartedResolve = resolve; });
    const patchStatuses = [];

    const makeV2 = () => {
      const next = makeModelChanges(serverMarks);
      next.generatedAt = "2026-12-27T09:42:00.000Z";
      next.sourceRevision = "rev-v2-poll";
      next.cards[0].change = "Fresh v2 card after Context save (Poll race).";
      next.cards[0].fingerprint = "fp-card-camp-v2-poll";
      next.final = true;
      return next;
    };
    const makeStaleV1 = () => {
      const stale = makeModelChanges({ cards: {}, questions: {} });
      stale.generatedAt = "2026-12-27T09:32:00.000Z";
      stale.sourceRevision = "rev-v1-poll";
      stale.cards[0].change = "STALE_POLL_GEN_V1_CARD";
      stale.cards[0].fingerprint = "fp-card-camp-stale-v1-poll";
      stale.final = true;
      return stale;
    };

    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      await ctx.addInitScript(() => {
        localStorage.setItem("vs.skin", "on");
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.conf.viewMode", "changes");
      });
      const page = await ctx.newPage();
      page.setDefaultTimeout(8000);
      await page.route("**/api/**", route => {
        const path = new URL(route.request().url()).pathname;
        return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
      });
      await page.route("**/__vibesquad/**", async route => {
        const req = route.request();
        const path = new URL(req.url()).pathname;
        const method = req.method();
        if (path === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
        if (path === "/__vibesquad/conference/rooms" && method === "GET") {
          const { rounds, ...rest } = room;
          return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
        }
        if (path === `/__vibesquad/conference/rooms/${ROOM_ID}` && method === "GET") {
          return route.fulfill({ json: { ok: true, room } });
        }
        if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/docs` && method === "POST") {
          const body = JSON.parse(req.postData() || "{}");
          const doc = {
            id: "doc-m1-poll-race",
            name: body.name,
            text: body.text,
            chars: String(body.text ?? "").length,
            addedAt: "2026-12-27T09:41:00.000Z",
            enabled: true,
            pinned: false,
            sentInRound: null,
          };
          room = { ...room, docs: [...room.docs, doc] };
          docSaved = true;
          return route.fulfill({ json: { ok: true, room, doc } });
        }
        if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes` && method === "GET") {
          if (!docSaved) {
            pollGetCount += 1;
            if (pollGetCount === 1) {
              return route.fulfill({
                json: { ok: true, generating: true, needsGenerate: false, changes: { ...makeFallbackChanges(), final: false } },
              });
            }
            return route.fulfill({
              json: { ok: true, generating: false, needsGenerate: true, changes: { ...makeFallbackChanges(), final: false } },
            });
          }
          return route.fulfill({
            json: { ok: true, generating: false, needsGenerate: false, changes: makeV2() },
          });
        }
        if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/generate` && method === "POST") {
          pollGenStartedResolve();
          await new Promise(resolve => { releasePollGen = resolve; });
          await route.fulfill({ json: { ok: true, changes: makeStaleV1() } });
          return;
        }
        if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && method === "PATCH") {
          const body = JSON.parse(req.postData() || "{}");
          if (body.fingerprint !== "fp-card-camp-v2-poll") {
            patchStatuses.push(409);
            return route.fulfill({ status: 409, json: { ok: false, error: "Stale card mark", changes: makeV2() } });
          }
          serverMarks = applyServerPatch(serverMarks, body);
          patchStatuses.push(200);
          return route.fulfill({ json: { ok: true, marks: serverMarks } });
        }
        return route.fulfill({ json: { ok: true } });
      });

      await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
      await pollGenStarted;

      // Save Context doc while poll-triggered POST /changes/generate is in flight.
      await page.getByTestId("conf-context-toggle").click();
      await page.getByLabel("Document name").fill("Poll Race.md");
      await page.getByLabel("Document text").fill("Fresh doc text superseding poll-triggered generate.");
      await page.getByRole("button", { name: "Add doc" }).click();

      const campCard = page.locator('[data-card-id="card-camp"]');
      await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"]')?.textContent?.includes("Fresh v2 card after Context save (Poll race)."));
      await campCard.getByTestId("conf-mark-keep").waitFor();

      // Release delayed stale v1 response from poll-triggered generate (delivered over the wire!).
      const staleResponsePromise = page.waitForResponse(
        res => res.url().includes(`/rooms/${ROOM_ID}/changes/generate`) && res.status() === 200,
      );
      releasePollGen();
      await staleResponsePromise;
      await page.waitForTimeout(250);

      assert.match(await campCard.innerText(), /Fresh v2 card after Context save \(Poll race\)\./);
      assert.doesNotMatch(await page.getByTestId("conf-changes-view").innerText(), /STALE_POLL_GEN_V1_CARD/);
      assert.equal(await page.getByTestId("conf-changes-error").count(), 0);
      assert.equal(await page.getByTestId("conf-changes-updating").count(), 0);
      await campCard.getByTestId("conf-mark-keep").click();
      await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"] [data-testid="conf-mark-keep"]')?.getAttribute("aria-pressed") === "true");
      assert.deepEqual(patchStatuses, [200]);
    } finally {
      releasePollGen?.();
      await ctx.close();
    }
  }
});

test("Conf104 M2: 503 on POST /changes/generate followed by recovery GET with no running job clears Making cards, shows error, and allows Retry", { timeout: 60_000 }, async () => {
  const room = makeRoom();
  let serverMarks = { cards: {}, questions: {} };
  let getCount = 0;
  let postCount = 0;

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const method = req.method();
      if (path === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (path === "/__vibesquad/conference/rooms" && method === "GET") {
        const { rounds, ...rest } = room;
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}` && method === "GET") {
        return route.fulfill({ json: { ok: true, room } });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes` && method === "GET") {
        getCount += 1;
        return route.fulfill({
          json: { ok: true, generating: false, needsGenerate: true, changes: { ...makeFallbackChanges(), final: false } },
        });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/generate` && method === "POST") {
        postCount += 1;
        if (postCount === 1) {
          return route.fulfill({
            status: 503,
            json: { ok: false, error: "Changes generator temporarily unavailable" },
          });
        }
        return route.fulfill({
          json: { ok: true, changes: { ...makeModelChanges(serverMarks), final: true } },
        });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && method === "PATCH") {
        serverMarks = applyServerPatch(serverMarks, JSON.parse(req.postData() || "{}"));
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });

    // After POST /changes/generate returns 503 and recovery GET confirms no running job,
    // Making cards must clear, the error banner must show, and Retry must be enabled.
    await page.getByTestId("conf-changes-error").waitFor();
    assert.match(await page.getByTestId("conf-changes-error").innerText(), /Changes generator temporarily unavailable/);
    assert.equal(await page.getByTestId("conf-changes-updating").count(), 0, "Making cards pill must disappear when recovery GET confirms no running job");
    assert.doesNotMatch(await page.getByTestId("conf-changes-view").innerText(), /Making cards/);
    assert.ok(getCount >= 2, `expected initial GET + recovery GET, got ${getCount}`);
    assert.equal(postCount, 1, "must not auto-re-POST after recovery GET confirms no running job");

    const retryBtn = page.getByTestId("conf-changes-retry");
    assert.equal(await retryBtn.isDisabled(), false, "Retry button must be enabled");

    // Clicking Retry succeeds cleanly and renders final cards with no error or Making cards pill.
    await retryBtn.click();
    const campCard = page.locator('[data-card-id="card-camp"]');
    await campCard.waitFor();
    assert.equal(await page.getByTestId("conf-changes-error").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-updating").count(), 0);
    assert.equal(postCount, 2, "clicking Retry must send one fresh POST /changes/generate");
    await campCard.getByTestId("conf-mark-keep").click();
    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"] [data-testid="conf-mark-keep"]')?.getAttribute("aria-pressed") === "true");
    assert.equal(serverMarks.cards["card-camp"]?.mark, "keep");
  } finally {
    await ctx.close();
  }
});

test("Conf106 M2: Retry on saved final fallback with 503 and unchanged recovery GET shows error instead of clearing it, and second Retry succeeds", { timeout: 60_000 }, async () => {
  const room = makeRoom();
  let serverMarks = { cards: {}, questions: {} };
  let getCount = 0;
  let postCount = 0;
  const savedFallback = () => ({ ...makeFallbackChanges(serverMarks), final: true });

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctx.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const method = req.method();
      if (path === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (path === "/__vibesquad/conference/rooms" && method === "GET") {
        const { rounds, ...rest } = room;
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}` && method === "GET") {
        return route.fulfill({ json: { ok: true, room } });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes` && method === "GET") {
        getCount += 1;
        // Return the exact same saved final fallback (same generatedAt + cardsRevision).
        return route.fulfill({
          json: { ok: true, generating: false, changes: savedFallback() },
        });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/generate` && method === "POST") {
        postCount += 1;
        if (postCount === 1) {
          return route.fulfill({
            status: 503,
            json: { ok: false, error: "Retry generator temporarily unavailable" },
          });
        }
        return route.fulfill({
          json: { ok: true, changes: { ...makeModelChanges(serverMarks), final: true } },
        });
      }
      if (path === `/__vibesquad/conference/rooms/${ROOM_ID}/changes/marks` && method === "PATCH") {
        serverMarks = applyServerPatch(serverMarks, JSON.parse(req.postData() || "{}"));
        return route.fulfill({ json: { ok: true, marks: serverMarks } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });

    // Initial load shows the saved final fallback cards with no error.
    await page.getByTestId("conf-changes-fallback").waitFor();
    assert.equal(await page.getByTestId("conf-changes-error").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-updating").count(), 0);
    assert.equal(getCount, 1);
    assert.equal(postCount, 0);

    // Click Retry -> POST returns 503 -> recovery GET returns exact same fallback (final: true, same generatedAt).
    await page.getByTestId("conf-changes-retry").click();
    await page.getByTestId("conf-changes-error").waitFor();
    assert.match(await page.getByTestId("conf-changes-error").innerText(), /Retry generator temporarily unavailable/);
    assert.equal(await page.getByTestId("conf-changes-updating").count(), 0, "Making cards must clear after unchanged recovery GET");
    assert.doesNotMatch(await page.getByTestId("conf-changes-view").innerText(), /Making cards/);
    assert.ok(getCount >= 2, `expected initial GET + recovery GET, got ${getCount}`);
    assert.equal(postCount, 1, "first Retry must only POST once");

    // Retry button must remain enabled and actually re-invoke POST /changes/generate.
    const retryBtn = page.getByTestId("conf-changes-retry");
    assert.equal(await retryBtn.isDisabled(), false, "Retry button must be enabled");
    await retryBtn.click();

    // Fresh model cards replace fallback and clear the error banner.
    const campCard = page.locator('[data-card-id="card-camp"]');
    await campCard.waitFor();
    assert.equal(await page.getByTestId("conf-changes-error").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-fallback").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-updating").count(), 0);
    assert.equal(postCount, 2, "second Retry must send a fresh POST /changes/generate");
    await campCard.getByTestId("conf-mark-keep").click();
    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"] [data-testid="conf-mark-keep"]')?.getAttribute("aria-pressed") === "true");
    assert.equal(serverMarks.cards["card-camp"]?.mark, "keep");
  } finally {
    await ctx.close();
  }
});
