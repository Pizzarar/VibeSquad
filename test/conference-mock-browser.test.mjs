import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, ensureDist, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const shotsDir = process.env.VS_TEST_CONFERENCE_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "hub-mock-conference");
const mockShotPath = "/home/brimblebean/.vibesquad/scratch/VibeSquad/ux-mock-final/shots/04-conference.png";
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
        owner: "Review the opening premise draft and sharpen what makes each round tense and memorable. Build on each other's ideas, disagree openly, and bring concrete moments of play.\n\n1. Premise: what pulls the player forward?\n2. Core loop: which manual steps stay fun?\n3. Failure: how should shortcuts come due fairly?",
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
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.removeItem("vs.skin"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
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

    // Verify duplicate flat station header is hidden under final-mock
    assert.equal(await page.locator(".shell-v2-station-header").isVisible(), false, "flat station header should be hidden under final-mock");

    // Dark screenshot at 1920x1040
    const darkShot = join(shotsDir, "conference-dark-1920x1040.png");
    await page.screenshot({ path: darkShot });

    // Verify dark contrast on key text elements (>=4.5:1)
    const darkChecks = await page.evaluate(() => {
      const sample = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        let bgEl = el;
        let bg = getComputedStyle(bgEl).backgroundColor;
        while (bgEl && (bg === "rgba(0, 0, 0, 0)" || bg === "transparent")) {
          bgEl = bgEl.parentElement;
          bg = bgEl ? getComputedStyle(bgEl).backgroundColor : "rgb(33, 22, 61)";
        }
        return { sel, color: getComputedStyle(el).color, bg };
      };
      return [
        sample(".conf-mock-models-title"),
        sample(".conf-mock-model-name"),
        sample(".conf-mock-seat-title"),
        sample(".conf-mock-seat-role.is-fin"),
        sample(".conf-mock-slate-title"),
        sample(".conf-mock-slate-sub"),
        sample(".conf-mock-round-status"),
        sample(".conf-mock-owner-text"),
        sample(".conf-mock-reply-excerpt"),
        sample(".conf-mock-token-note"),
      ].filter(Boolean);
    });
    for (const row of darkChecks) {
      const fg = parseRgb(row.color);
      const bg = parseRgb(row.bg);
      if (fg && bg) {
        const cr = contrastRatio(fg, bg);
        assert.ok(cr >= 4.5, `dark contrast ${row.sel}: ${cr.toFixed(2)} (${row.color} on ${row.bg})`);
      }
    }

    // Light theme screenshot + contrast check
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "light";
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "light" }));
    });
    await page.waitForTimeout(250);
    const lightShot = join(shotsDir, "conference-light-1920x1040.png");
    await page.screenshot({ path: lightShot });

    const lightChecks = await page.evaluate(() => {
      const sample = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        let bgEl = el;
        let bg = getComputedStyle(bgEl).backgroundColor;
        while (bgEl && (bg === "rgba(0, 0, 0, 0)" || bg === "transparent")) {
          bgEl = bgEl.parentElement;
          bg = bgEl ? getComputedStyle(bgEl).backgroundColor : "rgb(235, 224, 232)";
        }
        return { sel, color: getComputedStyle(el).color, bg };
      };
      return [
        sample(".conf-mock-models-title"),
        sample(".conf-mock-model-name"),
        sample(".conf-mock-seat-title"),
        sample(".conf-mock-seat-role.is-fin"),
        sample(".conf-mock-slate-title"),
        sample(".conf-mock-slate-sub"),
        sample(".conf-mock-round-status"),
        sample(".conf-mock-owner-text"),
        sample(".conf-mock-reply-excerpt"),
        sample(".conf-mock-token-note"),
      ].filter(Boolean);
    });
    for (const row of lightChecks) {
      const fg = parseRgb(row.color);
      const bg = parseRgb(row.bg);
      if (fg && bg) {
        const cr = contrastRatio(fg, bg);
        assert.ok(cr >= 4.5, `light contrast ${row.sel}: ${cr.toFixed(2)} (${row.color} on ${row.bg})`);
      }
    }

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
    // 1. Unavailable disclosure
    await page.locator(".conf-mock-unavail-sum").click();
    assert.equal(await page.getByText("Unavailable One").isVisible(), true);

    // 2. Seat reorder (Move seat 3 earlier) & Finalizer change
    await page.getByRole("button", { name: "Move seat 3 earlier" }).click();
    await page.waitForTimeout(100);
    assert.equal(state.roomPatches.length >= 1, true, "moving seat must patch room lineup");
    assert.equal(state.room.lineup[1].model, "codex-d");

    // 3. Context drawer toggle
    await page.getByTestId("conf-context-toggle").click();
    await page.getByTestId("conf-context-drawer").waitFor();
    await page.getByTestId("conf-context-toggle").click();
    assert.equal(await page.getByTestId("conf-context-drawer").count(), 0);

    // 4. Pin a hit captures element label (and does not trigger button action)
    await page.getByTestId("conf-pin-hit").click();
    await page.getByTestId("conf-pin-banner").waitFor();
    await page.getByTestId("conf-lineup-seat").first().click();
    await page.getByTestId("conf-pinned-tag").waitFor();
    assert.match(await page.getByTestId("conf-pinned-tag").innerText(), /Model Alpha/);

    // 5. Pitch to Conference sends round
    await page.getByLabel("Pitch").fill("Follow-up pitch text");
    await page.getByRole("button", { name: "Pitch to Conference", exact: true }).click();
    await page.waitForTimeout(150);
    assert.equal(state.pitches.length, 1);
    assert.equal(state.pitches[0].message, "Follow-up pitch text");

    // 6. Take to Decide files pointer via POST /__vibesquad/vs-log and jumps to Decide (never answers inline)
    await page.getByTestId("conf-take-to-decide").click();
    await page.waitForTimeout(250);
    assert.equal(state.vsLogPosts.length, 1, "Take to Decide must file via /__vibesquad/vs-log");
    assert.equal(state.vsLogPosts[0].type, "needs-you");
    assert.match(state.vsLogPosts[0].summary, /Conference Slate: Premise Review/);
    assert.equal(state.vsLogPosts[0].text.includes("Keep the core loop"), false, "must not copy raw untrusted Slate body into decision card");

    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join("; ")}`);
  });
});
