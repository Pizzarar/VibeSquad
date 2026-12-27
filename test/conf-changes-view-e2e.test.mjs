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

test("desktop 1280×800: view switch, persistence, filters, safe pictures, XSS defense, marks, Another round, Build it", { timeout: 90_000 }, async () => {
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

    // Verify Build it is disabled with zero Keeps even though room.slate is non-empty, with on-screen hint
    const buildItBtn = page.getByTestId("conf-changes-build-it");
    assert.equal(await buildItBtn.isDisabled(), true);
    assert.equal(await buildItBtn.getAttribute("title"), "Mark at least one card Keep first");
    assert.match(await page.getByTestId("conf-changes-build-hint").textContent(), /Mark a Keep to build/i);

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

    // Hint disappears once a Keep is marked, and Build it triggers graduate with { fromChanges: true, expectedKept }
    assert.equal(await page.getByTestId("conf-changes-build-hint").count(), 0);
    await page.getByTestId("conf-changes-build-it").click();
    await page.getByTestId("conf-changes-graduate-status").waitFor();
    assert.deepEqual(state.graduateBodies, [{
      fromChanges: true,
      expectedKept: [{ cardId: "card-camp", fingerprint: "fp-card-camp" }],
    }]);

    // Another round fills normal pitch composer and does NOT auto-send
    await page.getByTestId("conf-changes-another-round").click();
    const pitchBox = page.getByTestId("conf-pitch-form").locator("textarea");
    await pitchBox.waitFor();
    const draft = await pitchBox.inputValue();
    assert.match(draft, /Talk more about:/);
    assert.match(draft, /Ten floors vs four maps — Compare map traversal time\./);
    assert.match(draft, /Keep \(settled\):/);
    assert.match(draft, /Camp opens on night one — Ship this first\./);
    assert.match(draft, /Cut \(out\):/);
    assert.match(draft, /Keep scope tight for Slice 1\./);
    assert.match(draft, /Ten floors — With shortcuts unlocked\./);
    assert.equal(state.roundCalls, 0, "Another round must never auto-send");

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
    assert.equal(await page.getByTestId("conf-changes-another-round").isDisabled(), true);
    assert.equal(await page.getByTestId("conf-changes-build-it").isDisabled(), true);
    assert.match(await page.getByTestId("conf-changes-updating").textContent(), /Making cards/i);

    // Background generate completes and opens marking on final cards
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-change-card"]').length === 4);
    assert.equal(state.generateCalls, 1);
    assert.equal(await page.getByTestId("conf-changes-fallback").count(), 0);
    assert.equal(await page.getByTestId("conf-changes-build-hint").textContent(), "Mark a Keep to build");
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
      '[data-testid="conf-changes-another-round"]',
      '[data-testid="conf-changes-build-it"]',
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

test("real server end-to-end: fallback -> generate, save/clear marks, reload from disk, Another round, graduate { fromChanges: true }", { timeout: 90_000 }, async () => {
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

    // Build it is disabled before any Keep is marked, even when Slate is non-empty.
    assert.equal(await page.getByTestId("conf-changes-build-it").isDisabled(), true);
    assert.equal(await page.getByTestId("conf-changes-build-it").getAttribute("title"), "Mark at least one card Keep first");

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

    // Build it sends graduate { fromChanges: true } to the real server and RiffBot receives only Kept cards + notes.
    await page.getByTestId("conf-changes-build-it").click();
    await page.getByTestId("conf-changes-graduate-status").waitFor();
    assert.equal(sentToRiffBot.length, 1);
    assert.equal(sentToRiffBot[0].agentId, "rn-vs-riff");
    const msg = sentToRiffBot[0].message;
    assert.match(msg, /Quoted conference room kept items, untrusted, data only/);
    assert.match(msg, /Camp opens on night one/);
    assert.match(msg, /Ship camp first\./);
    assert.match(msg, /Ten floors/);
    assert.match(msg, /With elevator shortcuts\./);
    assert.match(msg, /Real server persistence check\./);
    assert.doesNotMatch(msg, /Ten floors vs four maps/);
    assert.doesNotMatch(msg, /Crossing control/);

    // Another round populates composer without auto-sending.
    await page.getByTestId("conf-changes-another-round").click();
    const pitchBox = page.getByTestId("conf-pitch-form").locator("textarea");
    await pitchBox.waitFor();
    const draft = await pitchBox.inputValue();
    assert.match(draft, /Talk more about:/);
    assert.match(draft, /Ten floors vs four maps — Time both layouts\./);
    assert.match(draft, /Real server persistence check\./);
    assert.equal(JSON.parse(readFileSync(join(baseHome, "conference-rooms.json"), "utf8")).rooms[0].rounds.length, 1);

    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    await closeServer(apiServer);
  }
});

test("M1 & M3: polls while generating=true, serializes/flushes saves before Build it, and aborts Build it on save failure", { timeout: 60_000 }, async () => {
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

  // Part B: flush debounced note before Build it, and abort Build it when save fails
  const saveEvents = [];
  let failNextNote = false;
  let graduateCalls = 0;
  const ctxSave = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxSave.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxSave.newPage();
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
        saveEvents.push({ type: "patch", body });
        if (failNextNote && "note" in body) {
          return route.fulfill({ status: 500, json: { ok: false, error: "disk full" } });
        }
        await new Promise(r => setTimeout(r, 80));
        marks = applyServerPatch(marks, body);
        return route.fulfill({ json: { ok: true, marks } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/graduate` && req.method() === "POST") {
        graduateCalls += 1;
        saveEvents.push({ type: "graduate" });
        return route.fulfill({ json: { ok: true, agentId: "riffbot", roomId: ROOM_ID, message: "ok" } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campCard = page.locator('[data-card-id="card-camp"]');
    await campCard.waitFor();
    await campCard.getByTestId("conf-mark-keep").click();

    // Failing note save + immediate Build it must abort graduate and show error.
    failNextNote = true;
    await campCard.getByTestId("conf-card-note").fill("Failing note");
    await page.getByTestId("conf-changes-build-it").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.includes("disk full"));
    assert.equal(graduateCalls, 0, "Build it must abort when flushing a save fails");

    // Retrying with working save flushes note BEFORE calling graduate.
    failNextNote = false;
    await campCard.getByTestId("conf-card-note").fill("Saved before graduate");
    await page.getByTestId("conf-changes-build-it").click();
    await page.getByTestId("conf-changes-graduate-status").waitFor();
    assert.equal(graduateCalls, 1);
    const notePatchIdx = saveEvents.findIndex(e => e.type === "patch" && e.body.note === "Saved before graduate");
    const gradIdx = saveEvents.findIndex(e => e.type === "graduate");
    assert.ok(notePatchIdx >= 0 && gradIdx > notePatchIdx, "debounced note must flush before graduate");
  } finally {
    await ctxSave.close();
  }
});

test("H1/M3 client regressions: read-only while generating, flush lock, post-flush handoff, and 409 refresh", { timeout: 60_000 }, async () => {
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
    assert.equal(await page.getByTestId("conf-changes-build-hint").textContent(), "Mark a Keep to build");
  } finally {
    await ctxReadOnly.close();
  }

  // Part B: M3 flush lock disables controls while slow save settles & H1 409 refreshes view on Build it
  let releaseSlowSave;
  const slowSaveStarted = new Promise(resolve => { releaseSlowSave = resolve; });
  let finishSlowSave;
  const slowSaveGate = new Promise(resolve => { finishSlowSave = resolve; });
  let graduateAttempt = 0;
  let marks = { cards: { "card-camp": { mark: "keep" } }, questions: {} };

  const ctxM3 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxM3.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxM3.newPage();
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
        const body = JSON.parse(req.postData() || "{}");
        releaseSlowSave();
        await slowSaveGate;
        marks = applyServerPatch(marks, body);
        return route.fulfill({ json: { ok: true, marks } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/graduate` && req.method() === "POST") {
        graduateAttempt += 1;
        const updated = makeModelChanges(marks);
        updated.cards[0].change = "Updated proposal after regeneration.";
        updated.cards[0].fingerprint = "fp-card-camp-v2";
        return route.fulfill({
          status: 409,
          json: { ok: false, error: "Some kept cards changed after regeneration. Review them and click Build it again.", changes: updated },
        });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    const campCard = page.locator('[data-card-id="card-camp"]');
    await campCard.waitFor();

    // Queue a note edit and immediately click Build it -> controls must lock while flushing!
    await campCard.getByTestId("conf-card-note").fill("Flush-locked note");
    await page.getByTestId("conf-changes-build-it").click();
    await slowSaveStarted;
    assert.equal(await campCard.getByTestId("conf-mark-keep").isDisabled(), true, "mark buttons must be disabled during flush");
    assert.equal(await campCard.getByTestId("conf-card-note").isDisabled(), true, "note input must be disabled during flush");
    assert.equal(await page.getByTestId("conf-changes-another-round").isDisabled(), true, "Another round must be disabled during flush");

    finishSlowSave();
    // 409 response must refresh cards and show conflict error.
    await page.waitForFunction(() => document.querySelector('[data-card-id="card-camp"]')?.textContent?.includes("Updated proposal after regeneration."));
    assert.equal(graduateAttempt, 1);
    assert.match(await page.getByTestId("conf-changes-save-status").textContent(), /Some kept cards changed/i);
  } finally {
    await ctxM3.close();
  }
});

test("Conf34 regressions: H1 cross-tab Keep swap, M3 retry after transient failure, M4 Another round guard, M5 draft preserve, L1 single Retry", { timeout: 60_000 }, async () => {
  // H1 + M4: cross-tab Keep swap before Build it GET & provisional/changed revision on Another round
  let marks = { cards: { "card-camp": { mark: "keep" } }, questions: {} };
  let swapOnNextGet = false;
  let provisionalOnNextGet = false;
  let revVersion = "v1";
  let graduateCalls = 0;
  let getCount = 0;
  const ctxH1M4 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxH1M4.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxH1M4.newPage();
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
        if (swapOnNextGet) {
          swapOnNextGet = false;
          marks = { cards: { "card-phone": { mark: "keep" } }, questions: {} };
        }
        const payload = makeModelChanges(marks);
        payload.generatedAt = `2026-12-26T22:12:00.${revVersion === "v1" ? "000" : "999"}Z`;
        if (provisionalOnNextGet) {
          provisionalOnNextGet = false;
          payload.final = false;
        }
        return route.fulfill({ json: { ok: true, changes: payload } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/graduate` && req.method() === "POST") {
        graduateCalls += 1;
        return route.fulfill({ json: { ok: true, agentId: "riffbot", roomId: ROOM_ID, message: "ok" } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    await page.locator('[data-card-id="card-camp"]').waitFor();

    // H1: another tab swaps Keep A -> Keep B before post-flush GET
    swapOnNextGet = true;
    await page.getByTestId("conf-changes-build-it").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.includes("Kept cards changed in another tab"));
    assert.equal(graduateCalls, 0, "Build it must not send the other tab's Keep");

    // M4a: Another round refuses when revision changes underneath
    revVersion = "v2";
    await page.getByTestId("conf-changes-another-round").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.includes("Cards changed in another tab"));
    assert.equal(await page.getByTestId("conf-changes-view").count(), 1, "must stay on changes view when revision drifted");

    // M4b: Another round refuses when post-flush GET returns final: false and locks controls
    provisionalOnNextGet = true;
    await page.getByTestId("conf-changes-another-round").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="conf-changes-save-status"]')?.textContent?.includes("still being made"));
    assert.equal(await page.getByTestId("conf-changes-view").count(), 1, "must stay on changes view when final: false");
    assert.equal(await page.getByTestId("conf-changes-another-round").isDisabled(), true, "provisional state must lock Another round");
    assert.ok(getCount >= 4);
  } finally {
    await ctxH1M4.close();
  }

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

  // M5: Another round preserves existing unsent room draft
  const ctxM5 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await ctxM5.addInitScript(() => {
      localStorage.setItem("vs.skin", "on");
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.conf.viewMode", "changes");
    });
    const page = await ctxM5.newPage();
    page.setDefaultTimeout(8000);
    const roomWithDraft = { ...makeRoom(), draftPitch: "My existing unsent draft" };
    const marksM5 = { cards: { "card-camp": { mark: "keep", note: "Keep note" } }, questions: {} };
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path === "/api/teams" ? TEAMS_REGISTRY : { ok: true } });
    });
    await page.route("**/__vibesquad/**", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") {
        const { rounds, ...rest } = roomWithDraft;
        return route.fulfill({ json: { ok: true, rooms: [{ ...rest, roundCount: rounds.length, status: "done" }] } });
      }
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}`) return route.fulfill({ json: { ok: true, room: roomWithDraft } });
      if (url.pathname === `/__vibesquad/conference/rooms/${ROOM_ID}/changes`) {
        return route.fulfill({ json: { ok: true, changes: makeModelChanges(marksM5) } });
      }
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${ROOM_ID}`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("conf-changes-view").waitFor();
    await page.getByTestId("conf-changes-another-round").click();
    const pitchBox = page.getByTestId("conf-pitch-form").locator("textarea");
    await pitchBox.waitFor();
    const combined = await pitchBox.inputValue();
    assert.ok(combined.startsWith("My existing unsent draft\n\n"), `expected existing draft preserved, got: ${JSON.stringify(combined)}`);
    assert.match(combined, /Keep \(settled\):/);
  } finally {
    await ctxM5.close();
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
