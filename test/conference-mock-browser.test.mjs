import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, ensureDist, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { resolveManagedScratchRoot } from "../server/scratch-paths.mjs";

const shotsDir = process.env.VS_TEST_CONFERENCE_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "hub-mock-conference");
const mockShotPath = join(resolveManagedScratchRoot(), "VibeSquad", "ux-mock-final", "shots", "04-conference.png");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const SEATS_FIXTURE = [
  { provider: "claude", family: "claude", model: "claude-opus-a", label: "Model Alpha", available: true, images: true },
  { provider: "claude", family: "claude", model: "claude-sonnet-b", label: "Model Beta", available: true, images: true },
  { provider: "antigravity-cli", family: "gemini", model: "gemini-web-c", label: "Model Gamma", available: true, toolsAllowed: ["search_web"], images: false },
  { provider: "codex", family: "openai", model: "codex-d", label: "Model Delta", available: true, images: false },
  { provider: "codex", family: "openai", model: "codex-u1", label: "Unavailable One", available: false, reason: "CLI probe not ready" },
  { provider: "codex", family: "openai", model: "codex-u2", label: "Unavailable Two", available: false, reason: "Disabled by cap" },
];

function makeRoomFixture() {
  const lineup = [
    { provider: "claude", family: "claude", model: "claude-opus-a", label: "Model Alpha" },
    { provider: "antigravity-cli", family: "gemini", model: "gemini-web-c", label: "Model Gamma", toolsAllowed: ["search_web"] },
    { provider: "codex", family: "openai", model: "codex-d", label: "Model Delta" },
  ];
  return {
    id: "room-1",
    title: "Premise Review",
    archived: false,
    lineup,
    finalizer: 2,
    finalizerPinned: true,
    slate: "Harbor Loop: refined direction\nDesign direction for owner consideration. No build or team decisions.\n\nKeep the core loop focused on one repair pass per turn.",
    slateFlagged: false,
    docs: [
      { id: "doc-1", name: "brief.md", chars: 2400, addedAt: new Date().toISOString(), enabled: true, pinned: false, sentInRound: "round-1" },
    ],
    rounds: [
      {
        roundId: "round-1",
        ts: new Date().toISOString(),
        status: "done",
        owner: "Review the opening premise draft and sharpen what makes each round tense and memorable. Build on each other's ideas, disagree openly, and bring concrete moments of play.\n\n1. **Premise:** what pulls the player forward?\n2. Core loop: which manual steps stay fun?\n3. Failure: how should shortcuts come due fairly?",
        replies: [
          {
            seatIndex: 0,
            seat: lineup[0],
            status: "ok",
            text: "The crew copies your earlier habits.\n\nIf you skip a step once, they repeat it later when stakes are higher.",
            usage: { inputTokens: 120, outputTokens: 48, costUsd: 0.008 },
          },
          {
            seatIndex: 1,
            seat: lineup[1],
            toolsAllowed: ["search_web"],
            status: "ok",
            text: "Make later phases physically cut open your old builds.\n\nHidden shortcuts become visible cross-sections.",
            usage: { inputTokens: 160, outputTokens: 64, costUsd: 0.011 },
          },
          {
            seatIndex: 2,
            seat: lineup[2],
            status: "ok",
            text: "Let the player trade a finished item while keeping its warranty.\n\nThat creates long-tail risk without punishing curiosity.",
            usage: { inputTokens: 180, outputTokens: 70, costUsd: 0.012 },
          },
        ],
      },
    ],
    pendingImages: [],
  };
}

function makeSchedulerFixture() {
  return {
    projects: {
      vibesquad: { project: "vibesquad", held: false, waveNumber: 2, spendingLimit: { maxUsd: 200, maxTokens: 1_000_000 } },
    },
    work: [
      { workId: "w-1", project: "vibesquad", lane: "vibesquad", state: "active", nextAction: "Conference mock skin", spend: { usd: 1.5, tokens: 15000 } },
    ],
  };
}

function makeRoutes(state) {
  return [
    ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
    ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, exposedIps: [] } })],
    ["**/__vibesquad/scheduler/**", route => route.fulfill({ json: { ok: true, ...makeSchedulerFixture(), events: [], pending: {} } })],
    ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
    ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
    ["**/__vibesquad/leave?*", route => route.fulfill({ json: { ok: true, projects: [{ id: "vibesquad", keepBuilding: false }] } })],
    ["**/__vibesquad/decisions", route => route.fulfill({ json: { ok: true, items: state.decisions } })],
    ["**/__vibesquad/vs-log", async route => {
      const req = route.request();
      if (req.method() === "POST") {
        const body = req.postDataJSON();
        state.vsLogPosts.push(body);
        const decisionId = `ny-${String(state.vsLogPosts.length).padStart(20, "0")}`;
        if (body.type === "needs-you") {
          state.decisions.push({
            id: decisionId,
            squad: body.teamId || "vibesquad",
            lane: body.laneId || "vibesquad",
            kind: body.kind || "answer",
            ask: body.summary || body.text,
            decides: body.decides || "",
            lean: "",
            alts: [],
            ts: new Date().toISOString(),
          });
        }
        return route.fulfill({ json: { ok: true, entry: { ...body, ts: new Date().toISOString() }, decisionId } });
      }
      return route.fulfill({ json: { ok: true, entries: [] } });
    }],
    ["**/__vibesquad/council/seats*", route => route.fulfill({ json: { ok: true, seats: SEATS_FIXTURE } })],
    ["**/__vibesquad/conference/rooms**", async route => {
      const req = route.request();
      const pathname = new URL(req.url()).pathname;
      if (pathname.endsWith("/conference/rooms")) {
        return route.fulfill({ json: { ok: true, rooms: [{ id: state.room.id, title: state.room.title }] } });
      }
      if (pathname.endsWith("/conference/rooms/room-1")) {
        if (req.method() === "PATCH") {
          const patch = req.postDataJSON();
          state.roomPatches.push(patch);
          state.room = { ...state.room, ...patch };
        }
        return route.fulfill({ json: { ok: true, room: state.room } });
      }
      if (pathname.endsWith("/conference/rooms/room-1/round")) {
        const body = req.postDataJSON();
        state.pitches.push(body);
        state.room = {
          ...state.room,
          rounds: [
            ...state.room.rounds,
            {
              roundId: `round-${state.room.rounds.length + 1}`,
              ts: new Date().toISOString(),
              status: "done",
              owner: body.message,
              replies: [],
            },
          ],
        };
        return route.fulfill({ json: { ok: true, room: state.room } });
      }
      return route.fulfill({ status: 404, json: { ok: false, error: `unmocked ${pathname}` } });
    }],
  ];
}

function parseRgb(str) {
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(str);
  if (!m) return null;
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
}

function luminance({ r, g, b }) {
  const ch = [r, g, b].map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

function contrastRatio(fg, bg) {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const CONTRAST_SELECTORS = [
  ".conf-mock-subbar-desc",
  ".conf-mock-models-title",
  ".conf-mock-model-name",
  ".conf-mock-unavail-sum",
  ".conf-mock-seat-title",
  ".conf-mock-seat-role",
  ".conf-mock-seat-role.is-fin",
  ".conf-mock-free",
  ".conf-mock-slate-title",
  ".conf-mock-slate-sub",
  ".conf-mock-slate-open",
  ".conf-mock-round-status",
  ".conf-mock-owner-text",
  ".conf-mock-reply-name",
  ".conf-mock-reply-excerpt",
  ".conf-mock-chat-row button.conf-mock-continue-chat",
  ".conf-mock-chat-row button.conf-mock-write-here",
  ".conf-mock-composer-btns button.conf-primary",
  ".conf-mock-token-note",
];

async function assertContrast(page, label, selectors, fallbackBg) {
  const rows = await page.evaluate(([sels, fb]) => {
    const sample = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      let bgEl = el;
      let bg = getComputedStyle(bgEl).backgroundColor;
      while (bgEl && (bg === "rgba(0, 0, 0, 0)" || bg === "transparent")) {
        bgEl = bgEl.parentElement;
        bg = bgEl ? getComputedStyle(bgEl).backgroundColor : fb;
      }
      return { sel, color: getComputedStyle(el).color, bg };
    };
    return sels.map(sample).filter(Boolean);
  }, [selectors, fallbackBg]);
  assert.ok(rows.length > 0, `${label}: expected contrast samples`);
  for (const row of rows) {
    const fg = parseRgb(row.color);
    const bg = parseRgb(row.bg);
    if (fg && bg) {
      const cr = contrastRatio(fg, bg);
      assert.ok(cr >= 4.5, `${label} contrast ${row.sel}: ${cr.toFixed(2)} (${row.color} on ${row.bg})`);
    }
  }
}

async function openConference(page) {
  await page.getByTestId("shell-v2-frame").waitFor();
  const projectBtn = page.getByRole("button", { name: "VibeSquad", exact: true });
  if (await projectBtn.count() > 0 && await projectBtn.first().isVisible()) {
    await projectBtn.first().click();
  }
  const tab = page.locator("#station-tab-conference");
  if (await tab.count() > 0 && await tab.first().isVisible()) {
    await tab.first().click();
  } else {
    await page.getByRole("button", { name: "Conference", exact: true }).click();
  }
  await page.getByTestId("shell-v2-station-panel").waitFor();
}

test("Conference B6: skin OFF stays unchanged", { skip }, async t => {
  await ensureDist();
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const state = { room: makeRoomFixture(), decisions: [], vsLogPosts: [], roomPatches: [], pitches: [] };
    const { page } = await openPage({
      routeHandlers: makeRoutes(state),
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
      defaultTimeout: 10_000,
    });
    await openConference(page);
    await page.getByRole("heading", { name: "Seat Tray" }).waitFor();
    assert.equal(await page.getByTestId("conference-mock-shell").count(), 0, "mock shell must stay off when vs.skin is unset");
    assert.equal(await page.locator(".shell-v2-station-header").isVisible(), true, "existing station header stays visible when skin is off");
  });
});

test("Conference B6: final-mock dark/light/plain, Take to Decide, Pin a hit, seat controls, side-by-side shots", { skip }, async t => {
  mkdirSync(shotsDir, { recursive: true });
  await ensureDist();
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const state = { room: makeRoomFixture(), decisions: [], vsLogPosts: [], roomPatches: [], pitches: [] };
    const errors = [];
    const { page } = await openPage({
      routeHandlers: makeRoutes(state),
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
      defaultTimeout: 10_000,
    });
    page.on("pageerror", err => errors.push(`pageerror: ${err.message}`));

    await openConference(page);
    await page.getByTestId("conference-mock-shell").waitFor();
    await page.getByTestId("conf-lineup-seat").first().waitFor();
    await page.waitForTimeout(300);

    // Verify Conference uses the single shared frame window (one .mock-win, one 28px .mock-ramp, one 34px subbar)
    const stationPanel = page.getByTestId("shell-v2-station-panel");
    assert.equal(await stationPanel.locator(".mock-ramp").count(), 1, "Conference must render exactly one title bar");
    assert.equal(await stationPanel.locator("> .shell-v2-station-body .mock-win").count(), 0, "Conference body must not nest a second .mock-win inside the frame");
    assert.equal(await page.getByTestId("shell-v2-station-ramp").isVisible(), true, "shared station ramp must be visible");
    assert.equal((await page.getByTestId("shell-v2-station-ramp").innerText()).trim(), "Conference: Premise Review");
    assert.equal(await page.getByTestId("shell-v2-station-ramp").evaluate(el => Math.round(el.getBoundingClientRect().height)), 28);
    const subbar = page.getByTestId("shell-v2-station-subbar");
    assert.equal(await subbar.evaluate(el => Math.round(el.getBoundingClientRect().height)), 34);
    assert.equal(await page.locator(".conf-mock-subbar").count(), 0, "Conference must not stack a second subbar");
    assert.equal(await subbar.getByTestId("conf-room-menu-btn").isVisible(), true);
    assert.equal(await subbar.getByTestId("conf-context-toggle").isVisible(), true);
    assert.equal(await subbar.getByTestId("conf-pin-hit").isVisible(), true);
    assert.equal(await subbar.getByTestId("conf-ask-overlord").isVisible(), true);
    assert.equal(await subbar.locator(".shell-v2-station-actions").count(), 0, "Conference provides its own Pin a hit / Ask Overlord actions");

    // Dark screenshot at 1920x1040
    const darkShot = join(shotsDir, "conference-dark-1920x1040.png");
    await page.screenshot({ path: darkShot });

    // Verify dark contrast on key text elements (>=4.5:1)
    await assertContrast(page, "dark", CONTRAST_SELECTORS, "rgb(33, 22, 61)");

    // Light theme screenshot + contrast check
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "light";
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "light" }));
    });
    await page.waitForTimeout(250);
    const lightShot = join(shotsDir, "conference-light-1920x1040.png");
    await page.screenshot({ path: lightShot });

    await assertContrast(page, "light", CONTRAST_SELECTORS, "rgb(235, 224, 232)");

    // Context panel inherits skin tokens in both light and dark, anchors below the subbar toggle without shifting Relay Chat, and closes cleanly.
    const relayBeforeCtx = await page.locator(".conf-mock-relay").boundingBox();
    const ctxToggle = page.getByTestId("conf-context-toggle");
    await ctxToggle.click();
    const ctxDrawer = page.getByTestId("conf-context-drawer");
    await ctxDrawer.waitFor();
    assert.equal(await ctxDrawer.getAttribute("data-placement"), "popover");
    assert.equal(await ctxToggle.getAttribute("aria-controls"), await ctxDrawer.getAttribute("id"));
    const relayDuringCtx = await page.locator(".conf-mock-relay").boundingBox();
    assert.equal(Math.round(relayDuringCtx.y), Math.round(relayBeforeCtx.y), "Relay Chat top must not shift when Context opens inside StationFrame");
    assert.equal(Math.round(relayDuringCtx.height), Math.round(relayBeforeCtx.height), "Relay Chat height must not shift when Context opens inside StationFrame");
    const ctxToggleBox = await ctxToggle.boundingBox();
    const ctxDrawerBox = await ctxDrawer.boundingBox();
    assert.ok(ctxDrawerBox.y >= ctxToggleBox.y + ctxToggleBox.height - 1, "Context panel must anchor below StationSubbar toggle");
    await assertContrast(page, "light-context", [".conf-context-meta", ".conf-docs li strong"], "rgb(235, 224, 232)");
    await page.evaluate(() => { delete document.documentElement.dataset.theme; });
    await page.waitForTimeout(150);
    await assertContrast(page, "default-dark-context", [".conf-context-meta", ".conf-docs li strong"], "rgb(26, 17, 48)");
    await page.keyboard.press("Escape");
    assert.equal(await ctxDrawer.count(), 0);
    assert.equal(await ctxToggle.evaluate(el => el === document.activeElement), true, "Escape must restore focus to Context toggle");

    // Slim chat-first row shows when room has rounds, nothing unsent, and project chat exists; token note stays hidden.
    const chatRow = page.getByTestId("conf-mock-chat-row");
    await chatRow.waitFor();
    assert.equal(await page.getByTestId("conf-pitch-form").count(), 0);
    assert.equal(await page.getByTestId("conf-mock-token-note").count(), 0);
    assert.equal(await chatRow.getByRole("button", { name: "Continue in chat", exact: true }).isVisible(), true);
    assert.equal(await chatRow.getByRole("button", { name: "Write here", exact: true }).isVisible(), true);

    // Back to dark for plain-mode check
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
      document.documentElement.dataset.plain = "1";
    });
    await page.waitForTimeout(200);
    const plainShot = join(shotsDir, "conference-plain-1920x1040.png");
    await page.screenshot({ path: plainShot });
    const plainLineupBg = await page.locator(".conf-mock-lineup").evaluate(el => getComputedStyle(el).backgroundImage);
    assert.equal(plainLineupBg, "none", "plain mode must remove lineup gradient/dither");
    await page.getByTestId("conf-continue-chat").click();
    await page.waitForTimeout(100);
    assert.equal(await page.locator("#shell-v2-overlord-chat .composer textarea").evaluate(el => el === document.activeElement), true, "Continue in chat must focus project chat");
    const chatDraft = await page.locator("#shell-v2-overlord-chat .composer textarea").inputValue();
    assert.match(chatDraft, /Conference: Premise Review/);
    assert.match(chatDraft, /room: room-1/);
    assert.equal(state.pitches.length, 0, "Continue in chat must never send");
    // Clicking again does not duplicate the pointer and keeps any typed text.
    await page.locator("#shell-v2-overlord-chat .composer textarea").fill("Owner note\n");
    await page.getByTestId("conf-continue-chat").click();
    await page.waitForTimeout(100);
    const mergedDraft = await page.locator("#shell-v2-overlord-chat .composer textarea").inputValue();
    assert.match(mergedDraft, /^Owner note[\s\S]*Conference: Premise Review[\s\S]*room: room-1/);
    await page.getByTestId("conf-write-here").click();
    await page.getByTestId("conf-pitch-form").waitFor();
    const plainWellBorder = await page.locator(".conf-mock-composer-well").evaluate(el => getComputedStyle(el).borderTopWidth);
    assert.equal(plainWellBorder, "1px", "plain mode must fall back to 1px border on composer well");
    await page.evaluate(() => { delete document.documentElement.dataset.plain; });

    // Side-by-side composite (mock left vs ours right)
    if (existsSync(mockShotPath)) {
      const mockB64 = readFileSync(mockShotPath).toString("base64");
      const oursB64 = readFileSync(darkShot).toString("base64");
      const compositeB64 = await page.evaluate(async ([m, o]) => {
        const load = src => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
        const [mi, oi] = await Promise.all([load("data:image/png;base64," + m), load("data:image/png;base64," + o)]);
        const c = document.createElement("canvas");
        c.width = mi.width + oi.width + 16;
        c.height = Math.max(mi.height, oi.height);
        const ctx = c.getContext("2d");
        ctx.fillStyle = "#07040f";
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(mi, 0, 0);
        ctx.drawImage(oi, mi.width + 16, 0);
        return c.toDataURL("image/png").split(",")[1];
      }, [mockB64, oursB64]);
      writeFileSync(join(shotsDir, "conference-side-by-side-dark.png"), Buffer.from(compositeB64, "base64"));
    }

    // Exercise core Conference interactions:
    // 0. Owner pitch renders its numbered list and bold, with no raw markers left over
    const pitchText = page.locator(".conf-mock-owner-text").first();
    assert.equal(await pitchText.locator("ol > li").count(), 3);
    assert.equal(await pitchText.locator("li strong").first().innerText(), "Premise:");
    assert.equal((await pitchText.innerText()).includes("**"), false);
    assert.equal(await page.getByTestId("conf-free-seats").innerText().then(text => /^5\s+more can join\. Click a model to add it\.$/.test(text)), true);
    // The next-round note counts the seats and claims no token figure when no doc will be sent (doc-1 already went in round 1).
    assert.match(await page.getByTestId("conf-mock-token-note").innerText(), /^Next round: 3 models(?!, context)/);
    // An empty box sends nothing: the button only puts the cursor in it.
    await page.getByRole("button", { name: "Pitch to Conference", exact: true }).click();
    assert.equal(await page.getByLabel("Pitch").evaluate(el => el === document.activeElement), true);
    assert.equal(state.pitches.length, 0, "an empty pitch must never start a round");

    // 1. Unavailable disclosure
    await page.locator(".conf-mock-unavail-sum").click();
    assert.equal(await page.getByText("Unavailable One").isVisible(), true);

    // 2. Seat reorder (Move seat 3 earlier) & Finalizer change
    await page.getByRole("button", { name: "Move Model Delta earlier" }).click();
    await page.waitForTimeout(100);
    assert.equal(state.roomPatches.length >= 1, true, "moving seat must patch room lineup");
    assert.equal(state.room.lineup[1].model, "codex-d");

    // 3. Pin a hit captures element label (and does not trigger button action)
    await page.getByTestId("conf-pin-hit").click();
    await page.getByTestId("conf-pin-banner").waitFor();
    await page.getByTestId("conf-lineup-seat").first().click();
    await page.getByTestId("conf-pinned-tag").waitFor();
    assert.match(await page.getByTestId("conf-pinned-tag").innerText(), /Model 1, Model Alpha/);
    // Ask Overlord only fills the chat draft with the pinned spot.
    await page.getByTestId("conf-pinned-tag").getByRole("button", { name: "Ask Overlord" }).click();
    await page.getByTestId("conf-action-notice").waitFor();
    assert.match(await page.getByTestId("conf-action-notice").innerText(), /Nothing was sent/);
    assert.match(await page.locator("#shell-v2-overlord-chat textarea").inputValue(), /Looking at: Model 1, Model Alpha/);

    // 4. Pitch to Conference sends round (and enabled button stays readable)
    await page.getByLabel("Pitch").fill("Follow-up pitch text");
    assert.equal(await page.getByRole("button", { name: "Pitch to Conference", exact: true }).isDisabled(), false);
    await page.getByRole("button", { name: "Pitch to Conference", exact: true }).click();
    await page.waitForTimeout(150);
    assert.equal(state.pitches.length, 1);
    assert.equal(state.pitches[0].message, "Follow-up pitch text");

    // 5. Take to Decide files pointer via POST /__vibesquad/vs-log and jumps to Decide (never answers inline)
    await page.getByTestId("conf-take-to-decide").click();
    await page.waitForTimeout(250);
    assert.equal(state.vsLogPosts.length, 1, "Take to Decide must file via /__vibesquad/vs-log");
    assert.equal(state.vsLogPosts[0].type, "needs-you");
    assert.match(state.vsLogPosts[0].summary, /conference outcome: Premise Review/);
    assert.equal(state.vsLogPosts[0].text.includes("Keep the core loop"), false, "must not copy raw untrusted Slate body into decision card");

    // Same unchanged Slate again: reopens its card, never files a second one
    await openConference(page);
    await page.getByTestId("conf-take-to-decide").click();
    await page.waitForTimeout(250);
    assert.equal(state.vsLogPosts.length, 1, "an unchanged Slate must not be filed twice");

    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join("; ")}`);
  });
});

const mockInit = theme => `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}));`;

test("Conference page: start on a topic, an unavailable seat never sticks the room, agree/disagree, pin to Inbox, archived rooms", { skip }, async t => {
  mkdirSync(shotsDir, { recursive: true });
  await ensureDist();
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const state = { room: makeRoomFixture(), decisions: [], vsLogPosts: [], roomPatches: [], pitches: [] };
    state.room.slate = "Harbor Loop\nShort direction.\n\n## Where the seats agree\n- Alpha and Delta: keep one repair pass per turn\n\n## Where the seats disagree\n- Gamma wants **cross-sections**; Delta calls them noise";
    const seats = SEATS_FIXTURE.map(s => ({ ...s }));
    const creates = [], parked = [];
    let archived = [{ id: "old-1", title: "Old talk", archived: true }];
    let refuseStart = true;
    const { page } = await openPage({
      routeHandlers: [...makeRoutes(state),
        ["**/__vibesquad/council/seats*", route => route.fulfill({ json: { ok: true, seats } })],
        ["**/__vibesquad/inbox", async route => {
          if (route.request().method() !== "POST") return route.fulfill({ json: { ok: true, cards: [] } });
          parked.push(route.request().postDataJSON());
          return route.fulfill({ json: { ok: true, added: [{ id: "idea-1" }], cards: [] } });
        }],
        ["**/__vibesquad/conference/rooms/old-1", async route => {
          const old = { ...makeRoomFixture(), id: "old-1", title: "Old talk", archived: false };
          if (route.request().method() === "PATCH") archived = [];
          return route.fulfill({ json: { ok: true, room: old } });
        }],
        ["**/__vibesquad/conference/rooms/room-2**", async route => {
          if (route.request().url().endsWith("/round") && refuseStart) return route.fulfill({ status: 403, json: { ok: false, error: "seat unavailable (capped)" } });
          return route.fulfill({ json: { ok: true, room: state.room2 } });
        }],
        ["**/__vibesquad/conference/rooms?**", route => route.fulfill({ json: { ok: true, rooms: [
          { id: state.room.id, title: state.room.title, lineup: state.room.lineup, archived: false },
          ...(route.request().url().includes("includeArchived=1") ? archived : [])] } })],
        ["**/__vibesquad/conference/rooms", async route => {
          const body = route.request().postDataJSON();
          creates.push(body);
          state.room2 = { ...makeRoomFixture(), id: "room-2", title: body.title, lineup: body.lineup, finalizer: body.lineup.length - 1, finalizerPinned: false, slate: "", docs: [], rounds: [], draftPitch: body.draftPitch };
          return route.fulfill({ json: { ok: true, room: state.room2 } });
        }],
      ],
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: mockInit("dark"),
      defaultTimeout: 10_000,
    });
    await openConference(page);
    const points = page.getByTestId("conf-points");
    await points.waitFor();
    assert.match(await points.innerText(), /agree\s+Alpha and Delta: keep one repair pass per turn[\s\S]*disagree\s+Gamma wants cross-sections; Delta calls them noise/i);
    await page.screenshot({ path: join(shotsDir, "finish-room-1440.png") });
    await points.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(shotsDir, "finish-points-1440.png") });

    // Pin a reply, then keep it in the Inbox with the quote.
    await page.getByTestId("conf-pin-hit").click();
    await page.keyboard.press("Escape");
    assert.equal(await page.getByTestId("conf-pin-banner").count(), 0, "Esc leaves pinning");
    await page.getByTestId("conf-pin-hit").click();
    await page.getByTestId("conf-reply").nth(1).locator("button").click();
    await page.getByTestId("conf-pin-save").click();
    await page.getByText("Saved to the Inbox.").waitFor();
    assert.equal(parked.length, 1);
    assert.equal(parked[0].ideas.length, 1);
    assert.match(parked[0].ideas[0], /Model Gamma, round 1 reply[\s\S]*Premise Review[\s\S]*> Make later phases physically cut open/);

    // The Slate reads as text and is edited only on purpose.
    await page.locator(".conf-mock-slate-head").click();
    await page.getByRole("button", { name: "Edit the outcome" }).waitFor();
    await page.screenshot({ path: join(shotsDir, "finish-slate-1440.png") });
    await page.getByRole("button", { name: "Edit the outcome" }).click();
    assert.equal(await page.getByRole("textbox", { name: "Outcome text" }).inputValue(), state.room.slate);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.locator(".conf-mock-slate-head").click();

    // A seated model hits its limit while the page is open: named before starting, one press takes it out.
    Object.assign(seats[2], { available: false, reason: "capped" });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const problem = page.getByTestId("conf-seat-problem");
    await problem.waitFor();
    assert.equal(await page.getByTestId("conf-mock-chat-row").isVisible(), true, "slim chat row stays beside the seat-problem notice");
    assert.equal(await page.getByTestId("conf-mock-token-note").count(), 0, "token note stays hidden while composer is collapsed");
    assert.match(await problem.innerText(), /Model Gamma \(usage limit reached\) can’t answer right now/);
    await page.getByTestId("conf-write-here").click();
    await page.getByLabel("Pitch").fill("Next");
    assert.equal(await page.getByRole("button", { name: "Pitch to Conference", exact: true }).isDisabled(), true);
    await page.screenshot({ path: join(shotsDir, "finish-unavailable-1440.png") });
    await assertContrast(page, "problem", [".conf-mock-problem > span", ".conf-mock-seat-role[data-problem]", ".conf-points h3", ".conf-points li"], "rgb(33, 22, 61)");
    const lineupPatches = () => state.roomPatches.filter(p => p.lineup).length;
    const patches = lineupPatches();
    await page.getByRole("button", { name: "Move Model Delta earlier" }).click();
    await page.getByText("Take Model Gamma out first").waitFor();
    assert.equal(lineupPatches(), patches, "an edit the server would refuse is not sent");
    await page.getByRole("button", { name: "Take it out" }).click();
    await problem.waitFor({ state: "detached" });
    assert.deepEqual(state.room.lineup.map(s => s.label), ["Model Alpha", "Model Delta"]);
    assert.equal(await page.getByRole("button", { name: "Pitch to Conference", exact: true }).isDisabled(), false);

    // New conference: a topic plus models. Unavailable ones are named with the reason and can't be picked.
    await page.getByTestId("conf-room-menu-btn").click();
    await page.keyboard.press("Escape");
    assert.equal(await page.getByRole("button", { name: "New conference…" }).isVisible(), false, "Esc closes the Room menu");
    await page.getByTestId("conf-room-menu-btn").click();
    await page.getByRole("button", { name: "New conference…" }).click();
    const start = page.getByTestId("conf-start");
    const go = start.getByRole("button", { name: "Start conference" });
    await start.getByTestId("conf-start-unavailable").waitFor();
    assert.equal(await start.getByTestId("conf-start-unavailable").innerText(), "3 models can’t join: mostly usage limit reached", "one line until opened");
    await start.getByTestId("conf-start-unavailable").locator("summary").click();
    assert.match(await start.getByTestId("conf-start-unavailable").innerText(), /usage limit reached: Model Gamma/i);
    assert.equal(await go.isDisabled(), true, "no topic yet");
    await start.getByRole("textbox").fill("Should rivals exist?\nThink about pace.");
    // The last room's models are preselected, without the one that can't answer now.
    assert.deepEqual(await start.locator("[aria-pressed=true]").evaluateAll(els => els.map(el => el.textContent)), ["1Model Alpha", "2Model Deltawrites the outcome"]);
    await start.getByRole("button", { name: /Model Beta/ }).click();
    await page.screenshot({ path: join(shotsDir, "finish-start-1440.png") });
    await assertContrast(page, "start", [".conf-start-label", ".conf-start-seat", ".conf-start-unavail", ".conf-start-hint"], "rgb(33, 22, 61)");
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await page.waitForTimeout(200);
    await assertContrast(page, "start light", [".conf-start-label", ".conf-start-seat", ".conf-start-unavail", ".conf-start-hint"], "rgb(235, 224, 232)");
    await page.screenshot({ path: join(shotsDir, "finish-start-light-1440.png") });
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    // Refused at the start: one room, opened with its topic kept and the reason shown.
    await go.dblclick();
    await page.getByText("The first round did not start: one of the models can’t answer right now (usage limit reached).").waitFor();
    assert.equal(creates.length, 1, "a double press makes one room");
    assert.equal(creates[0].title, "Should rivals exist?");
    assert.deepEqual(creates[0].lineup.map(s => s.label), ["Model Alpha", "Model Delta", "Model Beta"]);
    assert.equal(await page.getByLabel("Pitch").inputValue(), "Should rivals exist?\nThink about pace.");

    // Archived rooms can come back.
    await page.getByTestId("conf-room-menu-btn").click();
    await page.getByRole("button", { name: "New conference…" }).click();
    await page.getByTestId("conf-archived").locator("summary").click();
    await page.getByRole("button", { name: "Bring back Old talk" }).click();
    await page.getByTestId("shell-v2-station-ramp").getByText("Conference: Old talk").waitFor();

    await page.setViewportSize({ width: 320, height: 700 });
    // Phones use their own shell; the page itself opens from its link.
    await page.goto(`${baseUrl}/?team=vibesquad&view=conference&room=room-1`);
    await page.getByTestId("conf-points").waitFor();
    await page.screenshot({ path: join(shotsDir, "finish-room-320.png") });
    assert.equal(await page.getByTestId("conference-room").evaluate(el => el.scrollWidth <= innerWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1), true, "no sideways scroll at 320");
  });
});

test("Conference page: no rooms opens the start form; a failed load can retry; an orphaned round says so", { skip }, async t => {
  await ensureDist();
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const state = { room: makeRoomFixture(), decisions: [], vsLogPosts: [], roomPatches: [], pitches: [] };
    Object.assign(state.room, { relayActive: false });
    state.room.rounds[0] = { ...state.room.rounds[0], status: "running", replies: state.room.rounds[0].replies.slice(0, 1) };
    let mode = "fail";
    const { page } = await openPage({
      routeHandlers: [...makeRoutes(state),
        ["**/__vibesquad/council/seats*", route => route.fulfill({ json: { ok: true, seats: SEATS_FIXTURE.map(s => ({ ...s, available: false, reason: "capped" })) } })],
        ["**/__vibesquad/conference/rooms?**", route => mode === "fail" ? route.fulfill({ status: 500, json: { ok: false, error: "conference request failed" } })
          : route.fulfill({ json: { ok: true, rooms: mode === "none" ? [] : [{ id: "room-1", title: "Premise Review" }] } })],
      ],
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: mockInit("dark"),
      defaultTimeout: 10_000,
    });
    await openConference(page);
    await page.getByText("Could not load the rooms").waitFor();
    mode = "none";
    await page.getByRole("button", { name: "Try again" }).click();
    await page.getByTestId("conf-start-none").waitFor();
    await page.getByTestId("conf-start").getByRole("textbox").fill("Later");
    assert.equal(await page.getByRole("button", { name: "Start conference" }).isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: "Save for later" }).isDisabled(), false);
    await page.screenshot({ path: join(shotsDir, "finish-none-1440.png") });
    mode = "one";
    await page.reload();
    await openConference(page);
    await page.getByTestId("conf-orphaned").waitFor();
    assert.equal(await page.locator(".conf-thinking").count(), 0, "nobody is shown as thinking");
    assert.equal(await page.getByTestId("conf-stop").count(), 0, "nothing is running, so there is nothing to stop");
    await page.getByText("Cut off by a restart").waitFor();
    assert.equal(await page.getByRole("button", { name: "Mark interrupted" }).isVisible(), true);
    await page.screenshot({ path: join(shotsDir, "finish-orphaned-1440.png") });
  });
});

test("Conference page: Archive and Mark interrupted ask in the page, and Escape closes only the question", { skip }, async t => {
  await ensureDist();
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const state = { room: makeRoomFixture(), decisions: [], vsLogPosts: [], roomPatches: [], pitches: [] };
    Object.assign(state.room, { relayActive: false });
    state.room.rounds[0] = { ...state.room.rounds[0], status: "running", replies: state.room.rounds[0].replies.slice(0, 1) };
    const interrupts = [];
    let boxes = 0;
    const { page } = await openPage({
      routeHandlers: [...makeRoutes(state), ["**/conference/rooms/room-1/interrupt", route => {
        interrupts.push(route.request().postDataJSON());
        state.room = { ...state.room, rounds: [{ ...state.room.rounds[0], status: "interrupted" }, ...state.room.rounds.slice(1)] };
        return route.fulfill({ json: { ok: true, room: state.room, changed: true } });
      }]],
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: mockInit("dark"),
      defaultTimeout: 10_000,
    });
    page.on("dialog", d => { boxes++; void d.dismiss(); });
    await openConference(page);
    const station = page.getByTestId("shell-v2-station-panel");
    const focused = () => page.evaluate(() => document.activeElement?.textContent?.trim());
    /** Escape from inside the question, from another control, and with nothing focused: each closes the question and nothing else. */
    const escapes = async (ask, open, trigger) => {
      for (const from of ["question", "outside", "nothing"]) {
        await open();
        await ask.waitFor();
        assert.equal(await focused(), "Cancel");
        if (from === "outside") await page.getByTestId("conf-context-toggle").focus();
        if (from === "nothing") await page.evaluate(() => document.activeElement.blur());
        await page.keyboard.press("Escape");
        await ask.waitFor({ state: "detached" });
        assert.equal(await station.isVisible(), true, `Escape from ${from}: the conference stays open`);
        assert.match(await focused(), from === "outside" ? /^Context/ : trigger, `Escape from ${from}: focus`);
      }
    };

    const mark = page.getByRole("button", { name: "Mark interrupted" }).first();
    const interruptAsk = page.getByTestId("conf-interrupt-confirm");
    await escapes(interruptAsk, () => mark.click(), /^Mark interrupted$/);
    assert.deepEqual(interrupts, []);
    await mark.click();
    const bottom = await mark.evaluate(el => el.getBoundingClientRect().bottom);
    assert.ok(bottom <= await interruptAsk.evaluate(el => el.getBoundingClientRect().top), "the button that asked does not cover the question");
    if (process.env.VS_TEST_WALK_SHOTS) await page.screenshot({ path: join(process.env.VS_TEST_WALK_SHOTS, "conf-question-dark.png"), clip: { x: 0, y: 40, width: 1440, height: 420 } });
    assert.match(await interruptAsk.textContent(), /Mark this round interrupted\?.*The answers so far are kept/);
    await page.getByTestId("conf-interrupt-confirm-yes").click();
    await page.getByTestId("conf-orphaned").waitFor({ state: "detached" });
    assert.deepEqual(interrupts, [{ roundId: state.room.rounds[0].roundId }]);
    assert.equal(await interruptAsk.count(), 0);

    const menu = page.locator("summary").filter({ hasText: /^Room/ });
    const archiveAsk = page.getByTestId("conf-archive-confirm");
    const openArchive = async () => { await menu.click(); await page.getByRole("button", { name: "Archive", exact: true }).click(); };
    await escapes(archiveAsk, openArchive, /^Room/);
    // An open menu holding the focus closes first, then the question.
    await openArchive();
    await menu.click();
    await page.keyboard.press("Escape");
    assert.equal(await archiveAsk.isVisible(), true, "the menu closed, the question is still there");
    await page.keyboard.press("Escape");
    await archiveAsk.waitFor({ state: "detached" });
    assert.equal(await station.isVisible(), true);
    assert.deepEqual(state.roomPatches, []);

    await openArchive();
    assert.match(await archiveAsk.textContent(), /Archive “.+”\? You can bring it back from New conference\./);
    await page.getByTestId("conf-archive-confirm-yes").click();
    await archiveAsk.waitFor({ state: "detached" });
    await page.waitForTimeout(200);
    assert.deepEqual(state.roomPatches, [{ archived: true }]);
    assert.equal(boxes, 0, "no browser box");
  });
});
