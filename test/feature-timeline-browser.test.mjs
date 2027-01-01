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
const LANE_NEXT = { "vibesquad/desk": [{ id: "unit-a", goal: "Coming tile list", status: "todo" }, { id: "unit-b", goal: "Ideas footer polish", state: "ready" }] };
const PROPOSALS = [{ id: "prop-1", teamId: "vibesquad", title: "Lane-free detail pane", status: "pending", createdAt: new Date(NOW - 3600_000).toISOString() }];

async function visit(t, { link = "connected", sched = "up", width = 1440, height = 900, theme = "light", init = "", seedFeatures = true, shot = "", coming = true, promises = [], work = [], find = [], agents = [], extraTeams = [] }, body) {
  const events = link === "none" ? [] : [{ kind: link }];
  const status = { projects: { vibesquad: { waveNumber: 1 }, ...Object.fromEntries(extraTeams.map(x => [x.id, { waveNumber: 1 }])) }, work: [...WORK, ...work], laneNext: coming ? LANE_NEXT : {}, promises };
  // withBrowserSession starts workTimeoutMs after slot acquisition so queue waits never consume the test budget (idea-4522).
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width, height }, colorScheme: theme },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.theme","${theme}");${seedFeatures ? 'localStorage.setItem("vs.timeline.promiseView.v2","features");' : ""}${init}
        window.EventSource = class { constructor(){ window.__fxEs = this; setTimeout(()=>{this.onopen&&this.onopen(); ${JSON.stringify(events)}.forEach(e => this.onmessage({data:JSON.stringify(e)})); this.onmessage({data:JSON.stringify({kind:"roster",agents:JSON.parse(sessionStorage.getItem("__fxRoster") || "null") || ${JSON.stringify([...AGENTS, ...agents])}})});},0);} close(){} };`,
      routeHandlers: [
        ["**/api/teams", r => r.fulfill({ json: { teams: [...teams, ...extraTeams], folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad", ...extraTeams.map(x => x.id)] } })],
        ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
        ["**/__vibesquad/scheduler/status", r => sched === "down" ? r.fulfill({ status: 500, json: { error: "x" } }) : r.fulfill({ json: status })],
        [/\/__vibesquad\/leave(?:\?|$)/, r => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: [
          { id: "i1", status: "accepted", text: "a", laneId: "desk", ts: NOW }, { id: "i2", status: "accepted", text: "b", laneId: "desk", ts: NOW },
          { id: "i3", status: "parked", text: "c", laneId: "desk", ts: NOW }, { id: "i4", status: "rejected", text: "d", laneId: "desk", ts: NOW },
          { id: "i5", status: "parked", parkedAt: new Date(NOW).toISOString(), text: "e", laneId: "desk", ts: NOW }] } })],
        ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: [] } })],
        [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, r => r.fulfill({ json: { ok: true, items: PROPOSALS, proposals: PROPOSALS } })],
        ["**/__vibesquad/proposals/find?*", r => r.fulfill({ json: { ok: true, items: find, complete: true } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Atimeline",
    });
    await (seedFeatures ? page.getByTestId("feature-timeline") : page.getByTestId("floor-view")).waitFor();
    await page.waitForTimeout(2000);
    await body(page, baseUrl);
    if (shot) await page.screenshot({ path: shot });
  });
}

test("Floor is the default view over an old saved v1 'board'; Features/Board/Waves stay reachable via Other views and a pick is remembered", { skip }, async t => {
  await visit(t, { seedFeatures: false, init: 'localStorage.setItem("vs.timeline.view.v1","board");' }, async page => {
    await page.getByTestId("floor-view").waitFor();
    assert.equal(await page.getByTestId("timeline-board").count(), 0, "lane board is not the default");
    await page.getByTestId("pv-other-views-btn").click();
    await page.getByTestId("pv-switch-board").click();
    await page.getByTestId("timeline-board").waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem("vs.timeline.promiseView.v2")), "board");
    await page.getByTestId("pv-other-views-btn").click();
    await page.getByTestId("pv-switch-waves").click();
    await page.locator(".tl-top").waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem("vs.timeline.promiseView.v2")), "waves");
    await page.getByTestId("pv-other-views-btn").click();
    await page.getByTestId("pv-switch-features").click();
    await page.getByTestId("feature-timeline").waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem("vs.timeline.promiseView.v2")), "features");
  });
});

test("rows, tiles, Coming list (count = rows), Quiet expand, keyboard, Ideas footer, no lane names outside the detail pane", { skip }, async t => {
  await visit(t, { shot: SHOTS && `${SHOTS}/test-1440-light.png` }, async page => {
    const fx = page.getByTestId("feature-timeline");
    const text = await fx.innerText();
    assert.match(text, /Quiet fold rule/);
    assert.match(text, /Bash npm test · \d+m \d\ds/, "live tool clock");
    const list = fx.getByTestId("fx-list");
    for (const lane of ["Desk Redesign", "Bug Chaser", "@desk", "@bug"]) assert.ok(!(await list.innerText()).includes(lane), `no lane name "${lane}" in the list`);
    // Ideas: N = still to triage (parked, no parkedAt: 1); accepted (2) and deferred (parked with parkedAt: 1) are counted apart; rejected never.
    assert.match(await fx.getByTestId("fx-ideas").innerText(), /Ideas \(1\)[\s\S]*2 accepted, not started · 1 deferred/);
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
    // Raw lane status never reaches the owner: these units carry the default "todo", which shows no word at all.
    for (const text of await rows.allInnerTexts()) assert.doesNotMatch(text, /\btodo\b|\bqueued\b|\bready\b/i, `raw status in "${text}"`);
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

test("errored row: Dismiss hides it, no Retry button", { skip }, async t => {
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

test("needs-you row: the jump button shows only with a copy on the page, and focuses it", { skip }, async t => {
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

test("unknown status: dashes, 'Status unknown', never 0 or an all-clear (guards the landed unknown copy)", { skip }, async t => {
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

test("Coming known and empty: says nothing is recorded as next, tile 0", { skip }, async t => {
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

// A pending proposal (open, has a promise, not authorized) as /proposals/find returns it.
const FIND = [{ laneId: "desk", proposal: { id: "prop-ok", title: "Phone layout for the Timeline", status: "open", promise: { goal: "Phone layout" } }, authorizationState: "none" }];
const PROMISES = [
  { project: "vibesquad", lane: "desk", proposalId: "pa-1", title: "Approved but not started", state: "awaiting-start" },
  { project: "vibesquad", lane: "desk", proposalId: "pa-2", title: "Marked in progress, nothing running", state: "in-progress" },
  { project: "vibesquad", lane: "desk", proposalId: "pa-3", title: "Already landed", state: "landed" },
];

test("Coming: a proposal waits for your OK; approved promises sit below, unnumbered and not counted; an in-progress one with no row stays visible", { skip }, async t => {
  await visit(t, { find: FIND, promises: PROMISES, shot: SHOTS && `${SHOTS}/test-1440-light-coming-approved.png` }, async page => {
    const fx = page.getByTestId("feature-timeline");
    await fx.getByTestId("fx-tile-coming").click();
    const prop = fx.getByTestId("fx-coming-row").filter({ hasText: "Phone layout for the Timeline" });
    await prop.first().waitFor({ timeout: 5_000 });
    assert.equal(await prop.count(), 1, "the pending proposal is a Coming row");
    assert.equal((await prop.getByTestId("fx-await").innerText()).trim(), "waiting for your OK");
    assert.equal(await prop.getAttribute("data-await"), "true");
    const rows = await fx.getByTestId("fx-coming-row").count();
    assert.equal((await fx.getByTestId("fx-tile-coming").locator("b").innerText()).trim(), String(rows), "the tile counts only the numbered rows");
    const group = fx.getByTestId("fx-approved");
    assert.match(await group.innerText(), /^Approved, progress not recorded \(2\)/i);
    assert.doesNotMatch(await group.innerText(), /next/i, "the group is never called next");
    assert.deepEqual(await group.getByTestId("fx-approved-row").locator(".fx-cname").allInnerTexts(), ["Approved but not started", "Marked in progress, nothing running"]);
    assert.equal(await group.locator(".fx-num").count(), 0, "not numbered");
    assert.equal(await group.locator("ol").count(), 0);
    assert.ok(await group.evaluate((g, ol) => !!(ol && (ol.compareDocumentPosition(g) & Node.DOCUMENT_POSITION_FOLLOWING)), await fx.locator("ol.fx-coming").elementHandle()), "below the numbered list");
    assert.doesNotMatch(await fx.getByTestId("fx-list").innerText(), /Already landed/, "a landed promise is done, not listed");
  });
});

test("Coming empty but approved not: says nothing is recorded as next and still shows the approved group", { skip }, async t => {
  await visit(t, { coming: false, promises: PROMISES.slice(0, 1) }, async page => {
    const fx = page.getByTestId("feature-timeline");
    await fx.getByTestId("fx-tile-coming").click();
    // The view's own pending proposal stub (PROPOSALS) is not a /find item, so nothing is coming.
    assert.equal((await fx.getByTestId("fx-tile-coming").locator("b").innerText()).trim(), "0");
    assert.match(await fx.getByTestId("fx-coming-empty").innerText(), /Nothing is recorded as next/);
    assert.match(await fx.getByTestId("fx-approved").innerText(), /Approved, progress not recorded \(1\)[\s\S]*Approved but not started/i);
  });
});

test("stopped unit: in Quiet with a Stopped pill, reason code and explanation, no button; Quiet's closed line names it", { skip }, async t => {
  // Shape of the live record (12-22): a parked wave unit whose checkpoint says needs-owner PROMISE_UNAUTHORIZED, no held ask behind it.
  const stoppedWork = { workId: "w-stop", project: "vibesquad", lane: "art", state: "parked", parkedAt: new Date(NOW).toISOString(), nextAction: "Sprite sheet export",
    retired: { outcome: "needs-owner", reason: "PROMISE_UNAUTHORIZED" },
    checkpoints: [{ id: "cp1", ts: new Date(NOW).toISOString(), summary: "wave unit needs-owner PROMISE_UNAUTHORIZED", nextAction: "Sprite sheet export" }] };
  await visit(t, { work: [stoppedWork] }, async page => {
    const fx = page.getByTestId("feature-timeline");
    assert.equal(await fx.locator(".fx-row", { hasText: "Sprite sheet export" }).count(), 0, "not in Shown");
    const why = fx.getByTestId("fx-quiet-why");
    assert.match(await why.innerText(), /^1 stopped · /);
    assert.doesNotMatch(await why.innerText(), /nothing needs you/, "no all-clear while a unit is stopped");
    await fx.getByTestId("fx-quiet").locator("> button").click();
    const item = fx.locator("#fx-quiet-list li[data-stopped]");
    assert.equal(await item.count(), 1);
    const text = await item.innerText();
    assert.match(text, /Sprite sheet export[\s\S]*Stopped[\s\S]*PROMISE_UNAUTHORIZED[\s\S]*\S/);
    assert.equal(await item.locator("button").count(), 1, "only the row itself (opens details); no Dismiss or Retry");
    assert.equal(await item.getByRole("button", { name: /Dismiss|Retry/ }).count(), 0);
    await item.locator("button").click();
    assert.match(await fx.getByTestId("fx-detail").innerText(), /Stopped/);
  });
});

test("keyboard and focus: tiles by arrows/Home/End, Quiet by Space, detail opens and closes on Enter, × returns focus to the row, Dismiss keeps focus in the list", { skip }, async t => {
  const quietStop = { workId: "w-stop-kbd", project: "vibesquad", lane: "art", state: "parked", parkedAt: new Date(NOW).toISOString(), nextAction: "Sprite sheet export",
    retired: { outcome: "needs-owner", reason: "PROMISE_UNAUTHORIZED" } };
  await visit(t, { work: [quietStop] }, async page => {
    const fx = page.getByTestId("feature-timeline");
    const active = () => page.evaluate(() => { const a = document.activeElement; return a ? `${a.getAttribute("data-list") ?? ""}|${a.className}|${a.closest(".fx-row")?.getAttribute("data-feature") ?? ""}` : ""; });
    await fx.getByTestId("fx-tile-now").focus();
    await page.keyboard.press("End");
    assert.match(await active(), /^done\|/);
    await page.keyboard.press("ArrowRight");
    assert.match(await active(), /^now\|/, "wraps");
    await page.keyboard.press("ArrowLeft");
    assert.match(await active(), /^done\|/);
    await page.keyboard.press("Home");
    assert.match(await active(), /^now\|/);
    // Quiet toggles with Space, and does not repeat failed rows already shown in fx-quiet-failures (L7).
    const quiet = fx.getByTestId("fx-quiet").locator("> button");
    await quiet.focus(); await page.keyboard.press("Space");
    assert.equal(await quiet.getAttribute("aria-expanded"), "true");
    const failNames = await fx.getByTestId("fx-quiet-failures").locator(".fx-qi").allInnerTexts();
    const quietListText = await fx.locator("#fx-quiet-list").innerText();
    for (const fn of failNames) assert.ok(!quietListText.includes(fn.split("\n")[0].trim()), `failed row "${fn}" is not duplicated in Quiet`);
    await page.keyboard.press("Space");
    assert.equal(await quiet.getAttribute("aria-expanded"), "false");
    // Detail: Enter on a row name opens it; Enter again or × closes it, and focus is back on that row's name.
    // (Esc belongs to the station strip: it closes the whole station, so the pane does not claim it.)
    const name = fx.locator(".fx-row .fx-name").first();
    const key = await name.evaluate(el => el.closest(".fx-row").getAttribute("data-feature"));
    await name.focus(); await page.keyboard.press("Enter");
    await fx.getByTestId("fx-detail").waitFor();
    assert.equal(await name.getAttribute("aria-pressed"), "true");
    await page.keyboard.press("Enter");
    assert.equal(await fx.getByTestId("fx-detail").count(), 0, "Enter on the same name closes it");
    await page.keyboard.press("Enter");
    await fx.getByTestId("fx-detail").getByRole("button", { name: "Close details" }).focus();
    await page.keyboard.press("Enter");
    await page.waitForTimeout(100);
    assert.equal(await fx.getByTestId("fx-detail").count(), 0, "× closes it");
    assert.equal((await active()).split("|")[2], key, "focus is back on the row that opened it");
    // Dismiss with the keyboard: the row leaves and focus lands on a neighbouring row, never <body>.
    const dismiss = fx.getByTestId("fx-dismiss").first();
    await dismiss.focus(); await page.keyboard.press("Enter");
    await page.waitForTimeout(200);
    assert.ok(await page.evaluate(() => !!document.activeElement?.closest('[data-testid="feature-timeline"]')), "focus stays in the Timeline after Dismiss");
  });
});

// Round 2 (Desk174 M1/M2, desk175 Major 1 + minors).
const MIXED = [
  { ...base, id: "rn-mix-run", title: "Bug2 · shared run", status: "running", labels: lab("bug", "worker", { feature: "Shared feature" }) },
  { ...base, id: "rn-mix-err", title: "Bug3 · shared err", status: "error", lastError: "Mixed agent crashed", labels: lab("bug", "worker", { feature: "Shared feature", job: "shared-err" }) },
  { ...base, id: "rn-twin-1", title: "Bug4 · twin one", status: "error", lastError: "Twin one failed", labels: lab("bug", "worker", { feature: "Twin errors" }) },
  { ...base, id: "rn-twin-2", title: "Bug5 · twin two", status: "error", lastError: "Twin two failed", labels: lab("bug", "worker", { feature: "Twin errors" }) },
];

test("M1/M2: a running row shows its errored agent with its own Dismiss; two errors in one row go one at a time", { skip }, async t => {
  await visit(t, { agents: MIXED }, async page => {
    const fx = page.getByTestId("feature-timeline");
    const mixed = fx.locator(".fx-row", { has: page.locator(".fx-name", { hasText: /^Shared feature$/ }) });
    assert.equal(await mixed.getAttribute("data-st"), "run", "a running agent keeps the row running");
    const line = mixed.getByTestId("fx-agent-error");
    assert.equal(await line.count(), 1, "the errored agent shows on the running row");
    assert.match(await line.innerText(), /Shared err stopped with an error: Mixed agent crashed/);
    assert.equal(await line.getByTestId("fx-open-agent").count(), 1);
    await line.getByTestId("fx-dismiss").click();
    await page.waitForTimeout(300);
    assert.equal(await mixed.count(), 1, "the row stays: its running agent is still there");
    assert.equal(await mixed.getByTestId("fx-agent-error").count(), 0);
    const twin = fx.locator(".fx-row", { has: page.locator(".fx-name", { hasText: /^Twin errors$/ }) });
    assert.equal(await twin.getByTestId("fx-dismiss").count(), 2, "one Dismiss per errored agent");
    await twin.getByTestId("fx-dismiss").first().click();
    await page.waitForTimeout(300);
    assert.equal(await twin.count(), 1, "the other error keeps the row");
    assert.match(await twin.getByTestId("fx-agent-error").innerText(), /Twin two failed/);
    assert.ok(await page.evaluate(() => !!document.activeElement?.closest(".fx-row")), "focus stays on the row");
    await twin.getByTestId("fx-dismiss").click();
    await page.waitForTimeout(300);
    assert.equal(await twin.count(), 0, "nothing left to show: the row goes");
  });
});

test("Major 1: Esc with a row detail open closes the detail and refocuses its row; the next Esc closes the station as before", { skip }, async t => {
  await visit(t, {}, async page => {
    const fx = page.getByTestId("feature-timeline");
    const name = fx.locator(".fx-row .fx-name").first();
    const key = await name.evaluate(el => el.closest(".fx-row").getAttribute("data-feature"));
    await name.focus(); await page.keyboard.press("Enter");
    await fx.getByTestId("fx-detail").waitFor();
    // Esc from inside the detail too: focus a detail button first.
    await fx.getByTestId("fx-detail").getByRole("button", { name: "Ask about this" }).focus();
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    assert.equal(await fx.getByTestId("fx-detail").count(), 0, "Esc closes the detail");
    assert.equal(await page.getByTestId("feature-timeline").count(), 1, "the Timeline stays open");
    assert.equal(await page.evaluate(() => document.activeElement?.closest(".fx-row")?.getAttribute("data-feature")), key, "focus back on its row");
    // Esc from the row name with the detail open.
    await page.keyboard.press("Enter");
    await fx.getByTestId("fx-detail").waitFor();
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    assert.equal(await fx.getByTestId("fx-detail").count(), 0);
    assert.equal(await page.getByTestId("feature-timeline").count(), 1);
    // No detail open: Esc is the station strip's again (it leaves the Timeline station).
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector('[data-testid="feature-timeline"]'), null, { timeout: 5000 });
  });
});

test("minors: Needs-you caption visible, Done reads 'not tracked' (not a dash), no 'Next up' on Coming rows, Quiet header only", { skip }, async t => {
  await visit(t, {}, async page => {
    const fx = page.getByTestId("feature-timeline");
    assert.match(await fx.getByTestId("fx-needs-caption").innerText(), /^Features only\. No other ask is open\.$/);
    assert.equal((await fx.getByTestId("fx-tile-done").locator("b").innerText()).trim(), "not tracked");
    const text = await fx.getByTestId("fx-list").innerText();
    assert.doesNotMatch(text, /Everything else/i);
    const quiet = fx.getByTestId("fx-quiet").locator("> button");
    if (await quiet.count()) { await quiet.click(); assert.equal(await fx.locator(".fx-qsum").count(), 0, "no stray summary line"); }
    await fx.getByTestId("fx-tile-coming").click();
    for (const row of await fx.getByTestId("fx-coming-row").allInnerTexts()) assert.doesNotMatch(row, /next up/i, row);
  });
});

// desk175 Major 2: same-reason errored rows fold into one expandable row below running work.
const silentErr = (id, feature) => ({ ...base, id, title: `Bug9 · ${feature}`, status: "error", labels: lab("bug", "worker", { feature }) });
const SILENT = [silentErr("rn-s1", "Silent one"), silentErr("rn-s2", "Silent two"), silentErr("rn-s3", "Silent three")];

test("Major 2: errored rows with the same reason fold into one row with a count; it expands with Open and Dismiss; a new one is flagged", { skip }, async t => {
  await visit(t, { agents: [...SILENT, ...MIXED.slice(0, 2)], shot: SHOTS && `${SHOTS}/test-1440-light-errgroup.png` }, async page => {
    const fx = page.getByTestId("feature-timeline");
    const group = fx.getByTestId("fx-error-group");
    assert.equal(await group.count(), 1);
    assert.match(await group.innerText(), /3 stopped with an error, no reason recorded/);
    assert.equal(await fx.locator('.fx-row[data-st="err"]', { hasText: "Silent" }).count(), 0, "collapsed: the grouped rows are not listed");
    // A single errored row with its own reason is not grouped; the running row with an errored agent stays with running work.
    assert.equal(await fx.locator(".fx-list > .fx-row", { hasText: "Pin did not save" }).count(), 1);
    const order = await fx.locator(".fx-list > .fx-row, .fx-list > .fx-errgroup").evaluateAll(els => els.map(el => el.classList.contains("fx-errgroup") ? "group" : el.dataset.st));
    assert.ok(order.lastIndexOf("run") < order.indexOf("group"), `group below running work: ${order}`);
    const head = group.locator(".fx-eg-head");
    assert.equal(await head.getAttribute("aria-expanded"), "false");
    await head.click();
    const rows = group.locator(".fx-row");
    assert.equal(await rows.count(), 3);
    for (const r of await rows.all()) { assert.equal(await r.getByTestId("fx-dismiss").count(), 1); assert.equal(await r.getByTestId("fx-open-agent").count(), 1); assert.ok((await r.locator(".fx-name").innerText()).startsWith("Silent")); }
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/test-1440-light-errgroup-open.png` });
    await rows.first().getByTestId("fx-dismiss").click();
    await page.waitForTimeout(300);
    assert.match(await group.innerText(), /^[\s\S]*2 stopped with an error/);
    // Dismissing one agent hides only that agent: the group stays open with the other two listed, and nothing reads as new.
    assert.equal(await head.getAttribute("aria-expanded"), "true");
    assert.deepEqual(await rows.locator(".fx-name").allInnerTexts().then(t => t.map(s => s.split("\n")[0]).sort()), ["Silent three", "Silent two"]);
    assert.equal(await group.getByTestId("fx-error-group-new").count(), 0, "a dismissal is not a new error");
    assert.ok(await page.evaluate(() => !!document.activeElement?.closest("[data-testid='fx-error-group'] .fx-row")), "focus stays in the group, on the next row");
    await head.click();
    assert.equal(await group.getByTestId("fx-error-group-new").count(), 0, "nothing new since the owner looked");
    // A new error with the same reason arrives: the closed group says so instead of swallowing it.
    await page.evaluate(agents => window.__fxEs.onmessage({ data: JSON.stringify({ kind: "roster", agents }) }), [...AGENTS, ...SILENT, ...MIXED.slice(0, 2), silentErr("rn-s4", "Silent four")]);
    await page.waitForTimeout(500);
    assert.match(await group.getByTestId("fx-error-group-count").innerText(), /^3$/);
    assert.equal((await group.getByTestId("fx-error-group-new").innerText()).trim(), "1 new");
    await head.click();
    await page.waitForTimeout(200);
    await head.click();
    assert.equal(await group.getByTestId("fx-error-group-new").count(), 0, "looked at: no longer new");
    // Dismiss down to one: a lone errored row is a plain row again.
    await head.click();
    for (let i = 0; i < 2; i++) { await group.locator(".fx-row").first().getByTestId("fx-dismiss").click(); await page.waitForTimeout(300); }
    assert.equal(await fx.getByTestId("fx-error-group").count(), 0);
    assert.equal(await fx.locator(".fx-list > .fx-row", { hasText: "Silent" }).count(), 1);
  });
});

test("Desk189 minor 3: with no stored baseline the first render seeds it, so a later arrival reads as new and the first ones do not", { skip }, async t => {
  await visit(t, { agents: SILENT }, async page => {
    const group = page.getByTestId("fx-error-group");
    assert.equal(await group.count(), 1);
    assert.equal(await group.getByTestId("fx-error-group-new").count(), 0, "the errors already there are not new");
    await page.evaluate(agents => window.__fxEs.onmessage({ data: JSON.stringify({ kind: "roster", agents }) }), [...AGENTS, ...SILENT, silentErr("rn-s4", "Silent four")]);
    await page.waitForTimeout(500);
    assert.equal((await group.getByTestId("fx-error-group-new").innerText()).trim(), "1 new", "never opened, still counted");
  });
});

test("Desk189 major: the Now view names what is coming above the fold and opens the Coming list", { skip }, async t => {
  await visit(t, { agents: SILENT }, async page => {
    const fx = page.getByTestId("feature-timeline");
    const line = fx.getByTestId("fx-coming-line");
    assert.match(await line.innerText(), /^Coming: Coming tile list · Ideas footer polish/);
    assert.doesNotMatch(await line.innerText(), /next|\+0 more/i);
    const box = await line.boundingBox();
    assert.ok(box && box.y + box.height <= 900, `visible without scrolling: ${JSON.stringify(box)}`);
    assert.match(await fx.getByTestId("fx-shown-head").innerText(), /running/i);
    await line.click();
    assert.equal(await fx.getByTestId("fx-tile-coming").getAttribute("aria-pressed"), "true");
  });
});

// Desk196 M2: the "N new" baseline is per project, and an error that arrives while the page is live is new, even the one that forms the group.
const OTHER = [{ id: "other", name: "Other Project", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "fix", name: "Fixes" }] }];
const otherErr = (id, feature) => ({ ...base, id, title: `Fix · ${feature}`, status: "error", labels: { team: "other", lane: "fix", role: "worker", feature } });
const newBadge = async page => { const g = page.getByTestId("fx-error-group"); return await g.count() ? (await g.getByTestId("fx-error-group-new").count() ? (await g.getByTestId("fx-error-group-new").innerText()).trim() : "none") : "no group"; };
const pushRoster = (page, agents) => page.evaluate(agents => { sessionStorage.setItem("__fxRoster", JSON.stringify(agents)); window.__fxEs.onmessage({ data: JSON.stringify({ kind: "roster", agents }) }); }, agents);

test("Desk196 M2: a second same-reason error arriving live forms the group as '1 new'; a reload keeps it new until opened", { skip }, async t => {
  await visit(t, { agents: [SILENT[0]] }, async page => {
    assert.equal(await newBadge(page), "no group", "one errored row is a plain row");
    await pushRoster(page, [...AGENTS, SILENT[0], SILENT[1]]);
    await page.waitForTimeout(500);
    assert.equal(await newBadge(page), "1 new", "the arrival that formed the group is new; the one already there is not");
    await page.reload();
    await page.getByTestId("feature-timeline").waitFor();
    await page.waitForTimeout(2000);
    assert.equal(await newBadge(page), "1 new", "after a reload: still new, the owner never opened it");
    await page.getByTestId("fx-error-group").locator(".fx-eg-head").click();
    await page.getByTestId("fx-error-group").locator(".fx-eg-head").click();
    assert.equal(await newBadge(page), "none", "looked at");
  });
});

test("Desk196 M2: another project's group with the same reason never reads as new from this one's baseline, and leaves it alone", { skip }, async t => {
  const roster = [...AGENTS, ...SILENT, otherErr("rn-o1", "Other one"), otherErr("rn-o2", "Other two")];
  await visit(t, { agents: SILENT, extraTeams: OTHER }, async page => {
    assert.equal(await newBadge(page), "none", "project A: the errors already there are not new");
    // The live roster carries both projects' agents (one stream for the window).
    await pushRoster(page, roster);
    await page.waitForTimeout(500);
    // In-app switch on the project rail: the Timeline station stays mounted, only its project changes.
    await page.getByRole("button", { name: /^Other Project,/ }).click();
    await page.waitForTimeout(1500);
    assert.match(page.url(), /team=other/);
    assert.match(await page.getByTestId("fx-error-group").innerText(), /2 stopped with an error/);
    assert.equal(await newBadge(page), "none", "project B: its own errors, there at its first live render, are not new");
    await page.getByRole("button", { name: /^Project,/ }).click();
    await page.waitForTimeout(1500);
    assert.match(page.url(), /team=vibesquad/);
    assert.equal(await newBadge(page), "none", "back on A: its baseline was not overwritten by B");
    await pushRoster(page, [...roster, silentErr("rn-s4", "Silent four")]);
    await page.waitForTimeout(500);
    assert.equal(await newBadge(page), "1 new");
  });
});

test("Desk197 major 2: Enter on the Coming line opens the Coming list and moves focus to it, never <body>", { skip }, async t => {
  await visit(t, { agents: SILENT }, async page => {
    const fx = page.getByTestId("feature-timeline");
    await fx.getByTestId("fx-coming-line").focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => (
      document.querySelector('[data-testid="fx-tile-coming"]')?.getAttribute("aria-pressed") === "true"
      && document.activeElement?.id === "fx-list"
    ));
    assert.equal(await fx.getByTestId("fx-tile-coming").getAttribute("aria-pressed"), "true");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "fx-list", "focus is on the opened list");
    await page.keyboard.press("Tab");
    assert.ok(await page.evaluate(() => document.activeElement !== document.body), "the next Tab continues from the list, not the top of the window");
  });
});

// Desk197 minor 1: a tile's label is never sliced by the tile: not "Done / not tracked" in a narrow panel, not "Features need you" at 1440 unknown.
const clippedTiles = page => page.locator(".fx-tile").evaluateAll(tiles => tiles.flatMap(tile => {
  const t = tile.getBoundingClientRect();
  return [...tile.querySelectorAll("span, b")].filter(el => {
    const r = el.getBoundingClientRect();
    return r.top < t.top - 0.5 || r.bottom > t.bottom + 0.5 || r.left < t.left - 0.5 || r.right > t.right + 0.5 || el.scrollWidth > el.clientWidth + 1;
  }).map(el => `${tile.dataset.list}: ${el.textContent}`);
}));
test("Desk197 minor 1: tile labels fit their tiles at 390 and 320 px panels and at 1440 with status unknown", { skip }, async t => {
  for (const width of [390, 320]) {
    await visit(t, { width: 800, height: 844, agents: SILENT }, async page => {
      await page.addStyleTag({ content: `.shell-v2-station-panel { width: ${width}px !important; max-width: ${width}px !important; min-width: ${width}px !important; }` });
      await page.waitForTimeout(300);
      assert.match(await page.getByTestId("fx-tile-done").innerText(), /not tracked/);
      assert.deepEqual(await clippedTiles(page), [], `${width}px panel`);
    });
  }
  await visit(t, { link: "none", sched: "down", coming: false }, async page => {
    assert.equal(await page.getByTestId("fx-needs-caption").count(), 0, "unknown: no caption beside the tiles");
    assert.deepEqual(await clippedTiles(page), [], "1440 unknown");
  });
});

test("idea-3563 & idea-3657: open Features detail pane at 1440x900 clears the view switch, and Board renders Part landed", { skip }, async t => {
  const promises = [{ project: "vibesquad", lane: "desk", proposalId: "half", title: "Half-landed promise", revision: 1, kind: "deliver", state: "part-landed", landing: "part-landed", landedSha: "a".repeat(40), landedAt: "2026-12-20T12:00:00Z", workIds: [] }];
  await visit(t, { width: 1440, height: 900, theme: "dark", promises }, async page => {
    const fx = page.getByTestId("feature-timeline");
    await fx.locator(".fx-name", { hasText: "Quiet fold rule" }).click();
    await fx.getByTestId("fx-detail").waitFor();
    const res = await page.evaluate(() => {
      const detail = document.querySelector(".fx-detail");
      const toggle = document.querySelector(".tb-viewtoggle");
      const otherBtn = document.querySelector('[data-testid="pv-other-views-btn"]');
      const dr = detail.getBoundingClientRect();
      const tr = toggle.getBoundingClientRect();
      const br = otherBtn.getBoundingClientRect();
      const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
      return {
        overlap: dr.left < tr.right - 0.5 && dr.right > tr.left + 0.5 && dr.top < tr.bottom - 0.5 && dr.bottom > tr.top + 0.5,
        otherBtnClickable: Boolean(hit && (hit === otherBtn || otherBtn.contains(hit))),
      };
    });
    assert.equal(res.overlap, false, "detail pane must not overlap the Timeline view switch");
    assert.equal(res.otherBtnClickable, true, "Other views switch button must remain clickable while detail pane is open");
    await fx.getByTestId("pv-other-views-btn").click();
    await fx.getByTestId("pv-switch-board").click();
    const board = page.getByTestId("timeline-board");
    await board.waitFor();
    const card = board.locator('.tb-it[data-item*="half"]');
    await card.waitFor();
    assert.match(await card.innerText(), /Part landed/);
    assert.doesNotMatch(await card.innerText(), /\bPROMISE\b/);
  });
});
