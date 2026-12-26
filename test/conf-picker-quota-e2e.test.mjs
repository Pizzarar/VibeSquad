// Real-browser test of the conference picker with mocked seats at 390px and 1280px:
// - "almost used up" shows on a joinable seat
// - a family with nothing joinable shows one line
// - a lineup seat never disappears
// - nothing is clipped
// - room UI reads reply.quotaExhausted directly (not guessed from error text)
// NO test.skip: a missing browser fails the run (a skip is not a pass).
import "./setup/hermetic.mjs";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { TEAMS_REGISTRY, browserSkipReason, ensureDist, findBrowser, resolvePlaywright, serveDist } from "../scripts/ui-overlap/env.mjs";

const UNPROBED = "unavailable: this model was not covered by the tools-off probe (re-probe to add it)";
const SEATS = [
  { provider: "codex", family: "codex", model: "gpt-6.2-sol", label: "GPT 6.2 Sol", available: true, almostUsedUp: true, toolsAllowed: [] },
  { provider: "codex", family: "codex", model: "gpt-6.3-astra", label: "GPT 6.3 Astra", available: false, reason: UNPROBED, toolsAllowed: [] },
  { provider: "codex", family: "codex", model: "gpt-5.4", label: "GPT 5.4", available: false, reason: UNPROBED, toolsAllowed: [] },
  { provider: "claude", family: "claude", model: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", available: true, toolsAllowed: [] },
  { provider: "claude", family: "claude", model: "claude-opus-5-5", label: "Claude Opus 5.5", available: false, reason: UNPROBED, toolsAllowed: [] },
  { provider: "ollama", family: "qwen", model: "qwen-a", label: "Qwen A", available: false, reason: UNPROBED, toolsAllowed: [] },
  { provider: "ollama", family: "qwen", model: "qwen-b", label: "Qwen B", available: false, reason: UNPROBED, toolsAllowed: [] },
];

function makeRoom() {
  const lineup = [
    { provider: "claude", family: "claude", model: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
    { provider: "codex", family: "codex", model: "gpt-5.4", label: "GPT 5.4" },
  ];
  return {
    id: "room-lq",
    title: "Quota picker check",
    archived: false,
    lineup,
    finalizer: 1,
    finalizerPinned: true,
    slate: "",
    slateFlagged: true,
    docs: [],
    pendingImages: [],
    rounds: [
      {
        roundId: "round-1",
        ts: new Date().toISOString(),
        status: "done",
        owner: "Check quota rendering",
        slateParseOk: false,
        replies: [
          {
            seatIndex: 0,
            seat: lineup[0],
            status: "ok",
            text: "Ready.",
            usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.001 },
          },
          {
            seatIndex: 1,
            seat: lineup[1],
            status: "error",
            // Intentionally neutral error text: UI must read quotaExhausted, not regex-guess from error.
            error: "provider stopped",
            quotaExhausted: true,
            usage: { inputTokens: 0, outputTokens: 0, costUsd: null },
          },
        ],
      },
    ],
  };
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

async function assertNoClipping(page, containerSel, vw) {
  const issues = await page.evaluate((sel) => {
    const out = [];
    const root = document.querySelector(sel);
    if (!root) return [`missing ${sel}`];
    const rb = root.getBoundingClientRect();
    if (root.scrollWidth > root.clientWidth + 2) {
      out.push(`${sel} overflows horizontally (${root.scrollWidth} > ${root.clientWidth})`);
    }
    for (const el of root.querySelectorAll('[data-testid="conf-start-seat"], [data-testid="conf-seat-almost-used-up"], [data-testid="conf-start-unavailable"]')) {
      const b = el.getBoundingClientRect();
      if (b.width === 0 || b.height === 0) continue;
      if (b.right > rb.right + 2 || b.left < rb.left - 2) {
        out.push(`${el.getAttribute("data-testid")} clipped by ${sel}: [${Math.round(b.left)}, ${Math.round(b.right)}] vs [${Math.round(rb.left)}, ${Math.round(rb.right)}]`);
      }
      if (el.scrollWidth > el.clientWidth + 2) {
        out.push(`${el.getAttribute("data-testid")} content overflows (${el.scrollWidth} > ${el.clientWidth})`);
      }
    }
    return out;
  }, containerSel);
  assert.deepEqual(issues, [], `no clipping at ${vw}px in ${containerSel}`);
}

for (const vw of [390, 1280]) {
  test(`conference picker at ${vw}px: almost used up, one line per unjoinable family, lineup seat kept, no clipping, quotaExhausted read directly`, async () => {
    const phone = vw < 700;
    const context = await browser.newContext({
      viewport: { width: vw, height: phone ? 844 : 800 },
      isMobile: phone,
      hasTouch: phone,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", e => errors.push(String(e)));

    const room = makeRoom();
    const roomSummary = {
      id: room.id, title: room.title, lineup: room.lineup, finalizer: room.finalizer,
      slate: room.slate, slateFlagged: room.slateFlagged, archived: false, roundCount: 1, status: "done",
    };

    await page.route("**/__vibesquad/**", route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
      if (url.pathname === "/__vibesquad/conference/rooms") return route.fulfill({ json: { ok: true, rooms: [roomSummary] } });
      if (url.pathname === `/__vibesquad/conference/rooms/${room.id}`) return route.fulfill({ json: { ok: true, room } });
      return route.fulfill({ json: { ok: true } });
    });
    await page.route("**/api/**", route => {
      const p = new URL(route.request().url()).pathname;
      if (p === "/api/teams") return route.fulfill({ json: TEAMS_REGISTRY });
      if (p === "/api/agents") return route.fulfill({ json: { agents: [] } });
      if (p === "/api/state" || p === "/api/status") return route.fulfill({ json: { ok: true, scheduler: { projects: {}, work: [] } } });
      return route.fulfill({ json: { ok: true } });
    });

    try {
      await page.goto(`${staticHost.baseUrl}/?team=vibesquad&view=conference&room=${room.id}`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="conf-reply"]');

      // 1) Room UI reads reply.quotaExhausted directly even though reply.error is neutral ("provider stopped").
      const failedReply = page.locator('[data-testid="conf-reply"][data-model="gpt-5.4"]');
      const failedText = await failedReply.innerText();
      assert.match(failedText, /usage limit reached/i, "reply summary reads quotaExhausted");
      assert.match(await page.locator(".conf-mock-slate-sub, .conf-warning").first().innerText(), /usage limit/i, "finalizer outcome notice reads quotaExhausted");

      // 2) Open New conference picker via Room menu and verify seat rules + layout.
      await page.getByTestId("conf-room-menu-btn").click();
      await page.getByRole("button", { name: "New conference…" }).click();
      const start = page.getByTestId("conf-start");
      await start.waitFor();

      // Joinable seat shows "almost used up".
      const badge = start.getByTestId("conf-seat-almost-used-up");
      await badge.waitFor();
      assert.equal((await badge.innerText()).trim(), "almost used up");

      // Expand unavailable details.
      const unavail = start.getByTestId("conf-start-unavailable");
      await unavail.waitFor();
      await unavail.locator("summary").click();
      const unavailText = await unavail.innerText();

      // Lineup seat (GPT 5.4) never disappears even though sibling GPT 6.2 Sol is joinable.
      assert.match(unavailText, /GPT 5\.4/, "lineup seat must remain visible");
      // Non-lineup unprobed sibling (GPT 6.3 Astra, Claude Opus 5.5) is omitted.
      assert.doesNotMatch(unavailText, /GPT 6\.3 Astra/, "unprobed non-lineup codex sibling hidden");
      assert.doesNotMatch(unavailText, /Claude Opus 5\.5/, "unprobed non-lineup claude sibling hidden");
      // Family with nothing joinable (Qwen) shows ONE line (not both Qwen A and Qwen B).
      assert.match(unavailText, /Qwen/i, "unjoinable family shown");
      assert.doesNotMatch(unavailText, /Qwen A|Qwen B/i, "individual unprobed models collapsed to one family line");

      // Nothing is clipped at this viewport width.
      await assertNoClipping(page, '[data-testid="conf-start"]', vw);

      assert.deepEqual(errors, [], `no page errors at ${vw}px`);
    } finally {
      await context.close();
    }
  });
}

test("timed-out finalizer reads 'Ran out of time after 20 minutes' with Retry Finalizer button", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));

  const room = makeRoom();
  room.id = "room-timeout";
  room.title = "Timeout check";
  room.rounds[0].replies[1] = {
    seatIndex: 1,
    seat: room.lineup[1],
    status: "timeout",
    text: "",
    timeoutMs: 1_200_000,
    error: "Ran out of time after 20 minutes",
    usage: { inputTokens: 0, outputTokens: 0, costUsd: null },
  };
  const roomSummary = {
    id: room.id, title: room.title, lineup: room.lineup, finalizer: room.finalizer,
    slate: room.slate, slateFlagged: room.slateFlagged, archived: false, roundCount: 1, status: "done",
  };

  await page.route("**/__vibesquad/**", route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/__vibesquad/council/seats") return route.fulfill({ json: { ok: true, seats: SEATS } });
    if (url.pathname === "/__vibesquad/conference/rooms") return route.fulfill({ json: { ok: true, rooms: [roomSummary] } });
    if (url.pathname === `/__vibesquad/conference/rooms/${room.id}`) return route.fulfill({ json: { ok: true, room } });
    return route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/**", route => {
    const p = new URL(route.request().url()).pathname;
    if (p === "/api/teams") return route.fulfill({ json: TEAMS_REGISTRY });
    if (p === "/api/agents") return route.fulfill({ json: { agents: [] } });
    if (p === "/api/state" || p === "/api/status") return route.fulfill({ json: { ok: true, scheduler: { projects: {}, work: [] } } });
    return route.fulfill({ json: { ok: true } });
  });

  try {
    await page.goto(`${staticHost.baseUrl}/?team=vibesquad&view=conference&room=${room.id}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="conf-reply"]');
    const timedReply = page.locator('[data-testid="conf-reply"][data-model="gpt-5.4"]');
    assert.match(await timedReply.innerText(), /Ran out of time after 20 minutes/i);
    assert.match(await page.locator(".conf-mock-slate-sub").innerText(), /ran out of time after 20 minutes/i);
    const retryBtn = page.getByTestId("conf-retry-finalizer-btn");
    assert.equal(await retryBtn.isVisible(), true);
    assert.match(await retryBtn.innerText(), /Try the last seat again/);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});
