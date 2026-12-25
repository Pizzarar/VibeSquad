// idea-2923 round 4 M1 e2e: a guest seat whose CLI version check is still running comes back `pending: true` from
// GET /council/seats. The built app re-fetches until it has a verdict:
//   - the Buddy launch card holds the launch (disabled "Checking seats…" button + checking status) while a requested seat
//     is pending, then launches with that seat in the lineup;
//   - the room's Seat Tray shows "Checking…" with + Add disabled, then enables the seat once it is available.
// NO test.skip: a missing browser fails the run (a skip is not a pass).
import "./setup/hermetic.mjs";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { TEAMS_REGISTRY, browserSkipReason, ensureDist, findBrowser, resolvePlaywright, serveDist } from "../scripts/ui-overlap/env.mjs";

const CLAUDE = { provider: "claude", model: "claude-sonnet-5-5", family: "claude", label: "Claude Sonnet 5.5", available: true, toolsAllowed: [] };
const SOL = { provider: "codex", model: "gpt-6.2-sol", family: "codex", label: "GPT-6.2 Sol", toolsAllowed: [] };
const PENDING = { ...SOL, available: false, pending: true, reason: "unavailable: checking `codex --version`; retry in a few seconds" };
const READY = { ...SOL, available: true };
/** The seat list for the n-th GET (1-based): pending for the first `pendingFor` calls, then the verdict. */
const seatsFor = (n, pendingFor) => [CLAUDE, n <= pendingFor ? PENDING : READY];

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

async function newPage(phone) {
  const context = await browser.newContext({
    viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 }, isMobile: phone, hasTouch: phone,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  await page.route("**/api/**", route => route.fulfill({ json: new URL(route.request().url()).pathname === "/api/teams" ? TEAMS_REGISTRY : { ok: true } }));
  return { context, page, errors };
}

const RIFF = {
  id: "rn-riff", title: "Buddy", status: "idle", cwd: "/workspace/project", provider: "codex",
  labels: { team: "vibesquad", lane: "riffbot", role: "brainstorm" },
};
const launchEntries = () => toTimeline([
  { type: "input", owner: true, text: "Plan a room", seq: 1, ts: 1700000000000 },
  { type: "output", text: ["Ready.", "```vs:conference", "title: Pending sync", `seats: ${CLAUDE.label} -> ${SOL.label}`, "```"].join("\n"), seq: 2, ts: 1700000000001 },
  { type: "turn_done", seq: 3, ts: 1700000000002 },
]);
/** Serve the Buddy chat with a vs:conference card. seats(route) answers GET /council/seats; creates collects POSTs. */
async function routeLaunchCard(context, page, mode, seats, creates) {
  const phone = mode !== false;
  const agent = RIFF;
  const entries = launchEntries();
  await context.addInitScript(({ agent, mode, phone }) => {
    localStorage.setItem("vs.skin", mode === "v2" ? "final-mock" : "off"); localStorage.setItem("vs.vibePicked", "1");
    if (mode === "classic") localStorage.setItem("vs.shell", "classic");
    if (mode === "v2") localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": phone ? "dark" : "light" }));
    window.EventSource = class {
      constructor() { setTimeout(() => { this.onopen?.(); this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: [agent] }) }); }, 0); }
      close() {}
    };
  }, { agent, mode, phone });
  await page.route("**/__vibesquad/**", async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path.endsWith("/council/seats")) return seats(route);
    if (req.method() === "POST" && path.endsWith("/conference/rooms")) {
      creates.push(req.postDataJSON());
      return route.fulfill({ status: 409, json: { ok: false, error: "stop here (test)" } });
    }
    const json = path.endsWith("/timeline") ? { entries, hasOlder: false }
      : path.endsWith("/runner/status") ? { enabled: true }
      : path.endsWith("/first-run/status") ? { ready: true, providers: [], git: { installed: true } }
      : path.endsWith("/log") ? [] : { ok: true };
    return route.fulfill({ json });
  });
}

for (const mode of [false, "classic", "v2"]) {
  const phone = mode !== false;
  const label = mode === false ? "desktop" : mode === "v2" ? "phone v2" : "phone classic";
  test(`launch card holds a pending seat, then launches with it (${label})`, { timeout: 45_000 }, async () => {
    const { context, page, errors } = await newPage(phone);
    const agent = RIFF;
    try {
      let seatCalls = 0;
      const gate = Promise.withResolvers(); // the verdict is served only after the held state was checked
      const creates = [];
      await routeLaunchCard(context, page, mode, async route => {
        const n = ++seatCalls;
        if (n > 2) await gate.promise;
        return route.fulfill({ json: { ok: true, seats: seatsFor(n, 2) } });
      }, creates);
      await page.goto(`${staticHost.baseUrl}/?team=vibesquad${mode === "v2" ? "" : `&agent=${agent.id}`}`, { waitUntil: "domcontentloaded" });
      if (mode === "classic") await page.getByTestId("phone-tab-riffbot").click();
      if (mode === "v2") {
        await page.getByTestId("phone-more").click();
        await page.getByTestId("phone-open-riffbot-btn").click();
      }
      const card = page.getByTestId("conference-launch");
      // Held: the pending seat is named, nothing is skipped, and the launch button is disabled.
      const checking = card.getByTestId("conference-launch-checking");
      await checking.waitFor();
      assert.match(await checking.innerText(), new RegExp(`Checking seats · ${SOL.label}`));
      const held = card.getByRole("button", { name: "Checking seats…" });
      assert.equal(await held.isDisabled(), true);
      assert.ok(!(await card.innerText()).includes("unavailable seats"), "a pending seat is not reported as unavailable");
      // The card re-fetched on its own while the seat was pending (the third GET waits on the gate).
      const deadline = Date.now() + 5000;
      while (seatCalls < 3 && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
      assert.equal(seatCalls, 3, "a pending seat triggers a re-fetch");
      assert.deepEqual(creates, [], "nothing was created while held");
      gate.resolve();
      const launch = card.getByRole("button", { name: "Launch Conference ↗" });
      await launch.waitFor();
      assert.equal(await launch.isEnabled(), true);
      assert.equal(await checking.count(), 0);
      await card.getByText(`${CLAUDE.label} → ${SOL.label}`, { exact: true }).waitFor();
      if (phone) await launch.tap(); else await launch.click();
      await card.getByRole("alert").waitFor();
      assert.equal(creates.length, 1);
      assert.deepEqual(creates[0].lineup.map(s => s.model), [CLAUDE.model, SOL.model], "the requested Codex seat is in the room");
      // Polling stopped at the verdict.
      const settled = seatCalls;
      await new Promise(r => setTimeout(r, 1200));
      assert.equal(seatCalls, settled, "no re-fetch once no seat is pending");
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
}

// idea-2923 round 5 M2: a seat GET that never answers ends in a timeout with Retry seats, and Retry issues a fresh GET
// (the hung one is not joined again).
test("launch card: a hung seat check times out with Retry seats; Retry fetches fresh and launches", { timeout: 45_000 }, async () => {
  const { context, page, errors } = await newPage(false);
  try {
    let seatCalls = 0;
    const hung = [];
    const creates = [];
    await routeLaunchCard(context, page, false, async route => {
      const n = ++seatCalls;
      if (n === 1) { hung.push(route); return; } // never answered
      return route.fulfill({ json: { ok: true, seats: seatsFor(n, 0) } });
    }, creates);
    await page.goto(`${staticHost.baseUrl}/?team=vibesquad&agent=${RIFF.id}`, { waitUntil: "domcontentloaded" });
    const card = page.getByTestId("conference-launch");
    await card.getByText("Checking seats…").first().waitFor();
    const retry = card.getByRole("button", { name: "Retry seats" });
    await retry.waitFor({ timeout: 15_000 }); // the GET deadline (SEAT_FETCH_TIMEOUT_MS, 8s)
    assert.match(await card.getByRole("alert").innerText(), /Seat check timed out/);
    assert.equal(seatCalls, 1);
    assert.equal(await card.getByRole("button", { name: "Launch Conference ↗" }).isDisabled(), true);
    await retry.click();
    const launch = card.getByRole("button", { name: "Launch Conference ↗" });
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="conference-launch"] button')]
      .some(b => b.textContent.includes("Launch Conference") && !b.disabled));
    assert.equal(seatCalls, 2, "Retry issued a fresh GET");
    await card.getByText(`${CLAUDE.label} → ${SOL.label}`, { exact: true }).waitFor();
    await launch.click();
    await card.getByRole("alert").waitFor();
    assert.deepEqual(creates[0]?.lineup.map(s => s.model), [CLAUDE.model, SOL.model]);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("room Seat Tray shows a pending seat as checking, then enables it", { timeout: 30_000 }, async () => {
  const { context, page, errors } = await newPage(false);
  try {
    await context.addInitScript(() => {
      localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "light" }));
    });
    const room = { id: "p4", title: "Pending tray", lineup: [CLAUDE], finalizer: 0, slate: "", slateFlagged: false, archived: false, rounds: [], docs: [] };
    let seatCalls = 0;
    const gate = Promise.withResolvers();
    await page.route("**/__vibesquad/**", async route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === "/__vibesquad/council/seats") {
        const n = ++seatCalls;
        if (n > 1) await gate.promise;
        return route.fulfill({ json: { ok: true, seats: seatsFor(n, 1) } });
      }
      const data = { "/__vibesquad/conference/rooms": { rooms: [{ ...room, roundCount: 0 }] }, "/__vibesquad/conference/rooms/p4": { room } };
      return route.fulfill({ json: { ok: true, ...data[pathname] } });
    });
    await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=p4`, { waitUntil: "domcontentloaded" });
    const screen = page.getByTestId("conference-room");
    const sol = screen.getByTestId("conf-seat").filter({ hasText: SOL.label });
    await sol.waitFor();
    assert.equal(await sol.getAttribute("data-pending"), "true");
    assert.equal(await sol.getByTestId("conf-seat-reason").innerText(), "Checking…");
    const add = sol.getByRole("button", { name: `Add ${SOL.label}` });
    assert.equal(await add.isDisabled(), true);
    const deadline = Date.now() + 5000;
    while (seatCalls < 2 && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
    assert.equal(seatCalls, 2, "the tray re-fetched while the seat was pending");
    gate.resolve();
    await page.waitForFunction(label => [...document.querySelectorAll('[data-testid="conf-seat"]')]
      .some(el => el.textContent.includes(label) && el.dataset.available === "true"), SOL.label);
    assert.equal(await sol.getAttribute("data-pending"), null);
    assert.equal(await sol.getByTestId("conf-seat-reason").count(), 0);
    assert.equal(await add.isEnabled(), true);
    const settled = seatCalls;
    await new Promise(r => setTimeout(r, 1200));
    assert.equal(seatCalls, settled, "no re-fetch once no seat is pending");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});
