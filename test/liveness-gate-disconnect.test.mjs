import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// idea-3221: every liveness surface reads the one runner link. Not demo mode (demo forces the link up): a fake EventSource
// confirms the runner ("connected" + a roster with running agents), then the runner drops. All claims must go away.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const OUT = process.env.VS_TEST_LIVENESS_SHOTS || "";
const saveShot = (page, name) => (OUT ? page.screenshot({ path: join(OUT, name) }) : Promise.resolve());
const registry = { ...TEAMS_REGISTRY, teams: TEAMS_REGISTRY.teams.map(team => ({ ...team, lanes: [...team.lanes, { id: "desk", name: "Desk" }] })) };
const work = [{ workId: "w-build", project: "vibesquad", lane: "desk", state: "active", nextAction: "Build the page" }];
const mk = (id, role, status = "running") => ({ id, title: id, status, cwd: "/workspace/vibesquad", provider: "codex", labels: { team: "vibesquad", lane: "desk", role } });
// Only a lead and a Buddy run, so "0 building" would be the old wrong copy.
const roster = [mk("rn-desk-lead", "lead"), mk("rn-desk-buddy", "brainstorm")];

const initScript = `
  localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.firstRunDone", "1"); localStorage.setItem("vs.shell", "v2");
  localStorage.setItem("vs.timeline.view.v1", "waves"); localStorage.setItem("vs.timeline.promiseView.v2", "waves");
  class FakeES { constructor() { window.emitRunner = e => this.onmessage?.({ data: JSON.stringify(e) });
    setTimeout(() => { this.onopen?.(); window.emitRunner({ kind: "connected" }); window.emitRunner({ kind: "roster", agents: ${JSON.stringify(roster)} }); }, 0); } close() {} }
  window.EventSource = FakeES;`;
const routeHandlers = [
  ["**/api/teams", route => route.fulfill({ json: registry })],
  ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
  ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work, projects: {} } })],
  ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [] } })],
  ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
  ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
];
const LIVE_CLAIM = /\b(\d+ agents? (running|building)|\d+ lanes? building|\d+ building|Building|working)\b/i;

async function open(openPage, baseUrl, url) {
  const { page } = await openPage({ url: baseUrl + url, contextOptions: { viewport: { width: 1920, height: 1080 } }, initScript, routeHandlers, defaultTimeout: 8000 });
  return page;
}

test("cockpit: rail, header and Build Flow drop live claims when the runner disconnects", { skip }, async t => {
  if (OUT) mkdirSync(OUT, { recursive: true });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const page = await open(openPage, baseUrl, "/?team=vibesquad&focus=1");
    const rail = page.locator('[data-rail-project="vibesquad"]');
    const header = page.locator(".shell-v2-project-state");
    const presence = page.getByTestId("shell-v2-build-presence");
    await page.getByTestId("rail-working-signal").first().waitFor();
    // Confirmed up, only a lead and a Buddy running: the copy counts them.
    assert.equal(await rail.getAttribute("data-state"), "building");
    assert.match(await rail.getAttribute("title"), /Building/);
    assert.equal(await header.getAttribute("data-state"), "building");
    assert.match(await presence.textContent(), /2 agents running/);
    assert.doesNotMatch(await presence.textContent(), /0 building|lanes idle/);
    await saveShot(page, "disconnect-1-up.png");

    await page.evaluate(() => window.emitRunner({ kind: "disconnected" }));
    await page.waitForFunction(() => !document.querySelector('[data-testid="rail-working-signal"]'));
    assert.equal(await rail.getAttribute("data-state"), "stale");
    assert.doesNotMatch(await rail.getAttribute("title"), /Building/);
    assert.doesNotMatch(await rail.getAttribute("aria-label"), /, building$/);
    assert.match(await rail.getAttribute("aria-label"), /last known: building/);
    // The header shows the amber non-claiming "Status unknown" state on link down (statusUnknown in BoringShellV2), not a "stale" building label.
    assert.equal(await header.getAttribute("data-state"), "unknown");
    assert.equal(await header.textContent(), "Status unknown · last known: 2 agents");
    assert.equal(await page.locator('[data-testid="header-working-signal"][data-working="on"]').count(), 0);
    assert.equal(await page.getByTestId("header-working-signal").count(), 0); // replaced by the amber Status unknown state
    const flow = await presence.textContent();
    assert.match(flow, /Runner offline/);
    assert.doesNotMatch(flow.replace(/last known:[^·]*/i, ""), LIVE_CLAIM);
    assert.equal(await presence.getAttribute("data-offline"), "true");
    await saveShot(page, "disconnect-2-down.png");
    // Reconnect: the claims return, so the gate is a gate and not a one-way switch.
    await page.evaluate(() => window.emitRunner({ kind: "connected" }));
    await page.waitForFunction(() => document.querySelector('[data-rail-project="vibesquad"]')?.getAttribute("data-state") === "building");
  });
});

test("Timeline Waves, Board tile and inspector drop live claims when the runner disconnects", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const page = await open(openPage, baseUrl, "/?team=vibesquad&focus=1&agent=station%3Atimeline");
    const timeline = page.getByTestId("shell-v2-timeline");
    await timeline.waitFor();
    const pulse = timeline.locator(".tl-build-pulse");
    await page.waitForFunction(() => /working/.test(document.querySelector(".tl-build-pulse")?.textContent ?? ""));
    assert.match(await pulse.textContent(), /2 working · nothing building/);
    assert.equal(await pulse.getAttribute("data-active"), "true");
    const facts = () => timeline.locator(".tl-inspector-body").textContent();
    assert.doesNotMatch(await facts(), /Agents building0(?!\s*·)/);
    await saveShot(page, "disconnect-3-timeline-up.png");

    await page.evaluate(() => window.emitRunner({ kind: "disconnected" }));
    await page.waitForFunction(() => /Runner offline/.test(document.querySelector(".tl-build-pulse")?.textContent ?? ""));
    assert.doesNotMatch(await pulse.textContent(), /quiet|working|building/i);
    assert.doesNotMatch(await pulse.getAttribute("aria-label"), /building|working|idle/i);
    assert.equal(await pulse.getAttribute("data-active"), "false");
    assert.equal(await timeline.locator('.tl-lens[data-lens="all"] b').textContent(), "—");
    assert.doesNotMatch(await timeline.locator(".tl-column-head").nth(1).textContent(), /Wave \d/);
    const down = await facts();
    assert.match(down, /Cards—/);
    assert.match(down, /Agents building—/);
    assert.doesNotMatch(down, /live work|idle spaces?|working/i);
    await saveShot(page, "disconnect-4-timeline-down.png");

    // Board view: the Active tile headline and its note.
    await page.evaluate(() => window.emitRunner({ kind: "connected" }));
    await page.getByTestId("pv-other-views-btn").click();
    await page.getByTestId("pv-switch-board").click();
    const tile = page.locator('.tb-tile[data-bucket="active"]');
    await tile.waitFor();
    await page.waitForFunction(() => /\d/.test(document.querySelector('.tb-tile[data-bucket="active"] b')?.textContent ?? ""));
    await saveShot(page, "disconnect-5-board-up.png");
    await page.evaluate(() => window.emitRunner({ kind: "disconnected" }));
    await page.waitForFunction(() => document.querySelector('.tb-tile[data-bucket="active"] b')?.textContent === "—");
    assert.match(await tile.textContent(), /Runner offline/);
    assert.doesNotMatch(await tile.textContent(), /nothing running|no agent running/);
    assert.equal(await page.getByTestId("board-row-working-signal").count(), 0);
    assert.equal(await page.locator('.tb-it[data-kind="run"], .tb-it[data-kind="rev"]').count(), 0);
    await saveShot(page, "disconnect-6-board-down.png");
  });
});
