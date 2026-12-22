import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// idea-3140 feature Timeline (Desk164): Features is the default Timeline view (also over an old saved "board"), tiles, Coming list,
// Quiet row, Dismiss, the jump to the existing answer copy, keyboard use and the unknown state.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const SHOTS = process.env.FX_SHOTS || "";
const NOW = Date.now();
const base = { provider: "claude", cwd: "/workspace/project" };
const lab = (lane, role, extra = {}) => ({ team: "vibesquad", lane, role, ...extra });
const AGENTS = [
  { ...base, id: "rn-overlord", title: "Overlord", status: "idle", labels: lab("hub", "lead") },
  { ...base, id: "rn-run1", title: "Desk1 · quiet-fold-rule", status: "running", openToolSince: NOW - 64_000, openToolName: "Bash npm test", labels: lab("desk", "worker", { job: "quiet-fold-rule" }) },
  { ...base, id: "rn-perm", title: "Desk2 · one-needs-you-list", status: "idle", pendingPermissions: [{ id: "p1" }], labels: lab("desk", "worker", { job: "one-needs-you-list" }) },
  { ...base, id: "rn-err", title: "Bug1 · pin-persist", status: "error", lastError: "Pin did not save", labels: lab("bug", "worker", { job: "pin-persist" }) },
];
const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "desk", name: "Desk Redesign" }, { id: "bug", name: "Bug Chaser" }, { id: "art", name: "Art direction" }] }];
const WORK = [
  { workId: "w-quiet", project: "vibesquad", lane: "desk", state: "active", nextAction: "quiet-fold-rule", dispatch: { attempts: [{ agentId: "rn-run1" }] } },
  { workId: "w-held", project: "vibesquad", lane: "art", state: "blocked", nextAction: "Palette swap", blockReason: "PROMISE_UNAUTHORIZED" },
];
const LANE_NEXT = { "vibesquad/desk": [{ id: "unit-a", goal: "Coming tile list", state: "ready" }, { id: "unit-b", goal: "Ideas footer polish", state: "ready" }] };
const PROPOSALS = [{ id: "prop-1", teamId: "vibesquad", title: "Lane-free detail pane", status: "pending", createdAt: new Date(NOW - 3600_000).toISOString() }];

async function visit(t, { link = "connected", sched = "up", width = 1440, height = 900, theme = "light", init = "", shot = "", coming = true }, body) {
  const events = link === "none" ? [] : [{ kind: link }];
  const status = { projects: { vibesquad: { waveNumber: 1 } }, work: WORK, laneNext: coming ? LANE_NEXT : {} };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width, height }, colorScheme: theme },
      initScript: `localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.theme","${theme}");${init}
        window.EventSource = class { constructor(){ setTimeout(()=>{this.onopen&&this.onopen(); ${JSON.stringify(events)}.forEach(e => this.onmessage({data:JSON.stringify(e)})); this.onmessage({data:JSON.stringify({kind:"roster",agents:${JSON.stringify(AGENTS)}})});},0);} close(){} };`,
      routeHandlers: [
        ["**/api/teams", r => r.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
        ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
        ["**/__vibesquad/scheduler/status", r => sched === "down" ? r.fulfill({ status: 500, json: { error: "x" } }) : r.fulfill({ json: status })],
        [/\/__vibesquad\/leave(?:\?|$)/, r => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: [
          { id: "i1", status: "accepted", text: "a", laneId: "desk", ts: NOW }, { id: "i2", status: "accepted", text: "b", laneId: "desk", ts: NOW },
          { id: "i3", status: "parked", text: "c", laneId: "desk", ts: NOW }, { id: "i4", status: "rejected", text: "d", laneId: "desk", ts: NOW }] } })],
        ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: [] } })],
        [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, r => r.fulfill({ json: { ok: true, items: PROPOSALS, proposals: PROPOSALS } })],
        ["**/__vibesquad/proposals/find?*", r => r.fulfill({ json: { ok: true, items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Atimeline",
    });
    await page.getByTestId("feature-timeline").waitFor();
    await page.waitForTimeout(2000);
    await body(page);
    if (shot) await page.screenshot({ path: shot });
  });
}

test("Features is the default view, also over an old saved v1 'board'; Board/Waves stay reachable and a pick is remembered", { skip, timeout: 90_000 }, async t => {
  await visit(t, { init: 'localStorage.setItem("vs.timeline.view.v1","board");' }, async page => {
    const fx = page.getByTestId("feature-timeline");
    assert.equal(await page.getByTestId("timeline-board").count(), 0, "lane board is not the default");
    await fx.getByRole("button", { name: "Board", exact: true }).click();
    await page.getByTestId("timeline-board").waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem("vs.timeline.view.v2")), "board");
    await page.getByRole("button", { name: "Waves", exact: true }).click();
    assert.equal(await page.evaluate(() => localStorage.getItem("vs.timeline.view.v2")), "waves");
    await page.getByRole("button", { name: "Features", exact: true }).click();
    await page.getByTestId("feature-timeline").waitFor();
  });
});

test("rows, tiles, Coming list (count = rows), Quiet expand, keyboard, Ideas footer, no lane names outside the detail pane", { skip, timeout: 90_000 }, async t => {
  await visit(t, { shot: SHOTS && `${SHOTS}/test-1440-light.png` }, async page => {
    const fx = page.getByTestId("feature-timeline");
    const text = await fx.innerText();
    assert.match(text, /Quiet fold rule/);
    assert.match(text, /Bash npm test · \d+m \d\ds/, "live tool clock");
    const list = fx.getByTestId("fx-list");
    for (const lane of ["Desk Redesign", "Bug Chaser", "@desk", "@bug"]) assert.ok(!(await list.innerText()).includes(lane), `no lane name "${lane}" in the list`);
    // Ideas: accepted only (2), parked counted apart (1).
    assert.match(await fx.getByTestId("fx-ideas").innerText(), /Ideas \(2\)[\s\S]*1 more parked/);
    // Coming tile: keyboard open, count equals rows, numbered, proposal waits for the OK.
    const tile = fx.getByTestId("fx-tile-coming");
    await fx.getByTestId("fx-tile-now").focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-list")), "coming");
    await page.keyboard.press("Enter");
    assert.equal(await tile.getAttribute("aria-pressed"), "true", "the open list is shown on its tile");
    const rows = fx.getByTestId("fx-coming-row");
    const n = await rows.count();
    assert.ok(n >= 2, `coming rows ${n}`);
    assert.equal((await tile.locator("b").innerText()).trim(), String(n), "tile count = rows");
    assert.equal(await fx.locator("ol.fx-coming").count(), 1, "ordered list");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/test-1440-light-coming.png` });
    await page.keyboard.press("Enter");
    assert.equal(await fx.getByTestId("fx-tile-now").getAttribute("aria-pressed"), "true", "second press goes back to Now");
    // Quiet: closed at first, expands in place with the keyboard.
    const quiet = fx.getByTestId("fx-quiet").locator("> button");
    if (await quiet.count()) {
      assert.equal(await quiet.getAttribute("aria-expanded"), "false");
      await quiet.focus(); await page.keyboard.press("Enter");
      assert.equal(await quiet.getAttribute("aria-expanded"), "true");
      assert.ok(await fx.locator("#fx-quiet-list li").count() > 0);
    }
    // Detail pane: lane names live here.
    await fx.locator(".fx-name", { hasText: "Quiet fold rule" }).click();
    assert.match(await fx.getByTestId("fx-detail").innerText(), /Desk Redesign/);
  });
});

test("errored row: Dismiss hides it, no Retry button", { skip, timeout: 90_000 }, async t => {
  await visit(t, {}, async page => {
    const fx = page.getByTestId("feature-timeline");
    const err = fx.locator('.fx-row[data-st="err"]');
    assert.ok(await err.count() > 0, "an errored row with an action is shown");
    assert.equal(await fx.getByRole("button", { name: /^Retry$/ }).count(), 0, "no Retry");
    const before = await err.count();
    await err.first().getByTestId("fx-dismiss").click();
    await page.waitForTimeout(300);
    assert.equal(await err.count(), before - 1);
  });
});

test("needs-you row: the jump button shows only with a copy on the page, and focuses it", { skip, timeout: 90_000 }, async t => {
  await visit(t, {}, async page => {
    const fx = page.getByTestId("feature-timeline");
    const ask = fx.getByTestId("fx-ask").first();
    await ask.waitFor();
    const jump = fx.getByTestId("fx-jump");
    const target = page.locator('[data-need-id="attention:rn-perm"], [data-need-id="rn-perm"], #boring-decision-card-rn-perm');
    if (await target.count() === 0) {
      assert.equal(await jump.count(), 0, "no dead jump button");
      // Put a copy on the page: the button appears, and it moves focus into that copy.
      await page.evaluate(() => { const li = document.createElement("li"); li.dataset.needId = "attention:rn-perm"; li.innerHTML = '<button type="button" id="probe-answer">Allow</button>'; document.body.append(li); });
    }
    await jump.first().waitFor();
    await jump.first().click();
    await page.waitForTimeout(400);
    assert.ok(await page.evaluate(() => !!document.activeElement?.closest('[data-need-id="attention:rn-perm"], [data-need-id="rn-perm"], [id^="boring-decision-card-"]')), "focus moved to the answer copy");
  });
});

test("unknown status: dashes, 'Status unknown', never 0 or an all-clear (guards the landed unknown copy)", { skip, timeout: 90_000 }, async t => {
  for (const cond of [{ link: "none" }, { link: "connected", sched: "down" }]) {
    await visit(t, { ...cond, shot: SHOTS && cond.link === "none" ? `${SHOTS}/test-1440-light-unknown.png` : "" }, async page => {
      const fx = page.getByTestId("feature-timeline");
      for (const which of ["now", "needs", "coming", "done"]) assert.equal((await fx.getByTestId(`fx-tile-${which}`).locator("b").innerText()).trim(), "—", `${which} tile is a dash`);
      const text = await fx.innerText();
      assert.match(text, /Status unknown|Runner status unknown|Runner offline/);
      assert.doesNotMatch(text, /Nothing is running|No feature is waiting|nothing needs you|Nothing is recorded as next/);
      await fx.getByTestId("fx-tile-coming").click();
      assert.equal(await fx.getByTestId("fx-coming-empty").count(), 0);
      assert.match(await fx.getByTestId("fx-list").innerText(), /Status unknown/);
    });
  }
});

test("Coming known and empty: says nothing is recorded as next, tile 0", { skip, timeout: 90_000 }, async t => {
  await visit(t, { coming: false }, async page => {
    const fx = page.getByTestId("feature-timeline");
    await fx.getByTestId("fx-tile-coming").click();
    const empty = fx.getByTestId("fx-coming-empty");
    if (await empty.count()) {
      assert.equal((await fx.getByTestId("fx-tile-coming").locator("b").innerText()).trim(), "0");
    } else {
      // A pending proposal still lists as coming: count must equal rows.
      assert.equal((await fx.getByTestId("fx-tile-coming").locator("b").innerText()).trim(), String(await fx.getByTestId("fx-coming-row").count()));
    }
  });
});
