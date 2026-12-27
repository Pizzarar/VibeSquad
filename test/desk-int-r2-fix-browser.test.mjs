import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// @desk-redesign int R2 fixes: no "0" under unknown status, 1024 board toolbar fits, More body's Live status clear of the footer, one Retry, no "Gated" tags, "Status unknown" board tile.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const agent = { id: "rn-overlord", title: "Overlord", status: "idle", provider: "codex", cwd: "/workspace/project", labels: { team: "vibesquad", lane: "hub", role: "lead" } };
const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }] }, { id: "other", name: "Other Project", lanes: [] }];
const ask = n => ({ id: `ny-00000000000000000${n}`, kind: "yesno", ask: `Ask number ${n}: ship the change?`, squad: "vibesquad", lane: "hub", lean: "Yes", ts: Date.now() - n * 60000, structured: true });

async function visit(t, { width = 1440, height = 900, asks = 0, down = true, url = "/?team=vibesquad&focus=1&agent=station%3Atimeline" }, body) {
  const items = Array.from({ length: asks }, (_, i) => ask(i + 1));
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width, height }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.timeline.view.v2","board");localStorage.setItem("vs.timeline.promiseView.v2","board");
        window.EventSource = class { constructor(){ setTimeout(()=>{this.onopen(); this.onmessage({data:JSON.stringify({kind:"roster",agents:[${JSON.stringify(agent)}]})});},0);} close(){} };`,
      routeHandlers: [
        ["**/api/teams", r => r.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad", "other"] } })],
        ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
        ["**/__vibesquad/scheduler/status", r => down ? r.fulfill({ status: 500, json: { error: "down" } }) : r.fulfill({ json: { projects: { vibesquad: { waveNumber: 1 } }, work: [] } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/decisions", r => r.fulfill({ json: { items } })],
        ["**/__vibesquad/proposals/find?*", r => r.fulfill({ json: { ok: true, items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
      url: baseUrl + url,
    });
    await page.waitForTimeout(2500);
    await body(page);
  });
}

test("Board shows the 'Status unknown' tile with a dash, not a zero count", { skip }, async t => {
  await visit(t, {}, async page => {
    const unknown = page.getByTestId("tb-active-unknown");
    await unknown.waitFor();
    assert.match(await unknown.innerText(), /Status unknown/);
    const tile = page.locator('.tb-tile[data-bucket="active"]');
    assert.equal((await tile.locator("b").innerText()).trim(), "—", "active count is a dash while status is unknown");
  });
});

test("Active / Ready shows no number while status is unknown", { skip }, async t => {
  await visit(t, { url: "/?team=vibesquad&focus=1" }, async page => {
    const count = page.getByTestId("shell-v2-build-slices-count");
    await count.waitFor();
    assert.equal((await count.innerText()).trim(), "— unknown");
    assert.doesNotMatch(await page.getByTestId("shell-v2-build-overview").innerText(), /Active \/ Ready\s*0/);
  });
});

test("1024: Board/Waves toggle and every count tile stay inside the board", { skip }, async t => {
  await visit(t, { width: 1024, height: 800, asks: 2 }, async page => {
    const board = await page.getByTestId("timeline-board").boundingBox();
    for (const loc of [page.getByTestId("pv-switch-floor"), page.getByTestId("pv-other-views-btn"), ...(await page.locator(".tb-tile").all())]) {
      const box = await loc.boundingBox();
      assert.ok(box && box.x >= board.x - 1 && box.x + box.width <= board.x + board.width + 1, `outside the board: ${JSON.stringify({ box, board })}`);
    }
    for (const tile of await page.locator(".tb-tile").all()) assert.ok(await tile.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "tile text clipped");
  });
});

test("scheduler down: exactly one visible Retry", { skip }, async t => {
  await visit(t, {}, async page => {
    await page.getByRole("button", { name: /^Retry$/ }).first().waitFor();
    assert.equal(await page.getByRole("button", { name: /^Retry$/ }).count(), 1);
  });
});

test("More body at 5 asks on Decide: Live status heading is visible and uncovered", { skip }, async t => {
  await visit(t, { asks: 5, down: false }, async page => {
    await page.getByTestId("shell-v2-decide-open").click();
    const view = page.getByTestId("boring-decisions-view");
    await view.waitFor();
    const fold = view.getByTestId("decide-more-fold");
    await fold.locator("summary.boring-decision-more-summary").click();
    const heading = fold.locator(".boring-decision-more-content").getByText(/live status/i).first();
    await heading.scrollIntoViewIfNeeded();
    const seen = await heading.evaluate(el => {
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + Math.min(8, r.width / 2), r.top + Math.min(4, r.height / 2));
      return { visible: r.height > 4 && r.top >= 0 && r.bottom <= innerHeight + 1, covered: !(top === el || el.contains(top) || top?.contains(el)), r: { top: r.top, bottom: r.bottom, h: r.height } };
    });
    assert.ok(seen.visible && !seen.covered, `Live status heading visible and uncovered: ${JSON.stringify(seen)}`);
  });
});
