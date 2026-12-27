import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// @desk-redesign fx-r4: scheduler up + runner link not up shows "—" (no count, no Ready claim); Retry cue; hidden-answers hint; Gated tag fixture.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const agent = { id: "rn-overlord", title: "Overlord", status: "idle", provider: "codex", cwd: "/workspace/project", labels: { team: "vibesquad", lane: "hub", role: "lead" } };
const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "desk", name: "Desk" }] }];
const WORK = [
  { workId: "w1", project: "vibesquad", lane: "desk", state: "active", nextAction: "Build page layout" },
  { workId: "w2", project: "vibesquad", lane: "hub", state: "ready", nextAction: "Wire the footer" },
];
const ask = n => ({ id: `ny-00000000000000000${n}`, kind: "yesno", ask: `Ask number ${n}: ship the change?`, squad: "vibesquad", lane: "hub", lean: "Yes", ts: Date.now() - n * 60000, structured: true });

// link: "none" (stream opens, no backend event => unknown), "connected", "disconnected"
async function visit(t, { link = "none", width = 1440, height = 900, asks = 0, leave = true, shot = "", url = "/?team=vibesquad&focus=1", wait = "shell-v2-build-timeline", theme = "dark", shell = "v2", workTimeoutMs = 90_000 }, body) {
  const items = Array.from({ length: asks }, (_, i) => ask(i + 1));
  const events = link === "none" ? [] : [{ kind: link }];
  await withBrowserSession({ signal: t.signal, workTimeoutMs, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width, height }, colorScheme: theme },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","${shell}");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.timeline.view.v2","board");localStorage.setItem("vs.timeline.promiseView.v2","board");
        window.EventSource = class { constructor(){ setTimeout(()=>{this.onopen(); ${JSON.stringify(events)}.forEach(e => this.onmessage({data:JSON.stringify(e)})); this.onmessage({data:JSON.stringify({kind:"roster",agents:[${JSON.stringify(agent)}]})});},0);} close(){} };`,
      routeHandlers: [
        ["**/api/teams", r => r.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
        ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
        ["**/__vibesquad/scheduler/status", r => r.fulfill({ json: { projects: { vibesquad: { waveNumber: 1 } }, work: WORK } })],
        [/\/__vibesquad\/leave(?:\?|$)/, r => leave ? r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } }) : r.fulfill({ status: 500, json: { error: "x" } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/decisions", r => r.fulfill({ json: { items } })],
        ["**/__vibesquad/proposals/find?*", r => r.fulfill({ json: { ok: true, items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
      url: baseUrl + url,
    });
    if (width > 500 && wait) await page.getByTestId(wait).waitFor();
    await page.waitForTimeout(2500);
    await body(page);
    if (shot) await page.screenshot({ path: shot });
  });
}

const SHOTS = process.env.FX_R4_SHOTS || "";

for (const link of ["none", "disconnected"]) {
  test(`scheduler up, runner link ${link}: Active / Ready shows a dash, no 0 and no Ready claim`, { skip }, async t => {
    await visit(t, { link, shot: SHOTS && link === "disconnected" ? `${SHOTS}/1440-dark-up-linkdown.png` : "" }, async page => {
      const count = page.getByTestId("shell-v2-build-slices-count");
      await count.waitFor();
      assert.equal((await count.innerText()).trim(), "— unknown");
      assert.equal(await count.getAttribute("data-unknown"), "true");
      const overview = await page.getByTestId("shell-v2-build-overview").innerText();
      assert.doesNotMatch(overview, /Active \/ Ready\s*0/);
      assert.doesNotMatch(overview.replace("Active / Ready", ""), /\bReady\b|\bQueued\b/, "no scheduler Ready claim under unknown status");
      assert.match(overview, /last known: ready/i, "ready row is relabeled as last known under unknown status");
      { const tl = await page.getByTestId("shell-v2-build-timeline").innerText(); assert.doesNotMatch(tl, /\bQueued\b|\bBuilding\b|\d+ ready/, tl); }
    });
  });
}

test("scheduler up, runner link up: real count and Ready labels", { skip }, async t => {
  await visit(t, { link: "connected" }, async page => {
    const count = page.getByTestId("shell-v2-build-slices-count");
    assert.equal((await count.innerText()).trim(), "2");
    assert.match(await page.getByTestId("shell-v2-build-overview").innerText(), /Ready/);
  });
});

test("Keep building failure reads as an action: one Retry cue", { skip }, async t => {
  await visit(t, { link: "connected", leave: false }, async page => {
    const retry = page.getByRole("button", { name: /Keep building unavailable · Retry/ });
    assert.equal(await retry.count(), 1);
    assert.equal(await page.getByText(/Retry/).count(), 1, "one Retry word on screen");
  });
});

test("Build-flow cards carry no 'Gated' tag (gated nodes present)", { skip }, async t => {
  await visit(t, { link: "connected", asks: 2 }, async page => {
    const nodes = await page.getByTestId("shell-v2-build-node-gated").all();
    assert.ok(nodes.length > 0, "fixture must render gated nodes");
    for (const node of nodes) assert.doesNotMatch(await node.innerText(), /Gated/);
  });
});

test("phone 390: health dot carries a label", { skip }, async t => {
  await visit(t, { link: "none", width: 390, height: 844, shot: SHOTS ? `${SHOTS}/390-dark-amber-dot.png` : "" }, async page => {
    const dot = page.getByTestId("phone-health-dot");
    assert.equal(await dot.count(), 1);
    assert.ok((await dot.getAttribute("aria-label")).length > 0, "dot has an aria-label");
    assert.equal(await dot.getAttribute("aria-label"), await dot.getAttribute("title"));
  });
});

// colour helper: resolve any CSS colour (rgb, color-mix, color()) to [r,g,b] through a canvas.
async function rgbOf(locator, prop) {
  return locator.evaluate((el, p) => {
    const c = document.createElement("canvas"); c.width = c.height = 1;
    const x = c.getContext("2d");
    x.clearRect(0, 0, 1, 1); x.fillStyle = "#000"; x.fillStyle = getComputedStyle(el)[p]; x.fillRect(0, 0, 1, 1);
    return Array.from(x.getImageData(0, 0, 1, 1).data).slice(0, 3);
  }, prop);
}
const warm = ([r, g, b]) => r > g && r > b + 40 && r - g < 160 && !(g > r - 10); // amber/yellow-orange: red leads, blue low, green not dominant
const greenish = ([r, g, b]) => g > r + 10 || b > r + 10;

for (const [theme, link] of [["dark", "none"], ["dark", "disconnected"], ["light", "none"]]) {
  test(`${theme}, scheduler up, link ${link}: cockpit rows, count and header are amber and never Idle/Ready`, { skip }, async t => {
    await visit(t, { link, theme, shot: SHOTS && theme === "dark" && link === "none" ? `${SHOTS}/1440-dark-linknone.png` : "" }, async page => {
      const rows = page.locator('.shell-v2-build-slices li[data-unknown]');
      assert.ok(await rows.count() >= 1, "rows carry data-unknown");
      const row = rows.first();
      assert.ok(warm(await rgbOf(row.locator(".shell-v2-build-slice-dot"), "backgroundColor")), "dot is amber");
      assert.ok(warm(await rgbOf(row.locator(".shell-v2-build-slice-state"), "color")), "state label is amber");
      assert.ok(!greenish(await rgbOf(row.locator(".shell-v2-build-slice-copy b"), "color")), "lane name not green/teal");
      assert.match(await row.innerText(), /Status unknown/, "positive Status unknown label on the row");
      assert.doesNotMatch(await row.innerText(), /\bReady\b|\bActive\b|\bQueued\b/);
      const count = page.getByTestId("shell-v2-build-slices-count");
      assert.ok(warm(await rgbOf(count, "color")), "count dash is amber");
      const header = await page.locator(".shell-v2-header").innerText();
      assert.doesNotMatch(header, /\bIdle\b/i, header);
      assert.match(header, /Status unknown|Runner offline|Runner status unknown/i, header);
      const state = page.locator(".shell-v2-project-state").first();
      if (await state.count()) assert.ok(warm(await rgbOf(state, "color")), "header state is amber");
    });
  });
}

for (const [width, link] of [[1024, "none"], [1024, "disconnected"], [1440, "none"]]) {
  test(`timeline ${width}, scheduler up, link ${link}: Active and Coming tiles are amber, dash, no none-queued claim`, { skip }, async t => {
    await visit(t, { link, width, height: 800, url: "/?team=vibesquad&focus=1&agent=station%3Atimeline", wait: "timeline-board",
      shot: SHOTS && width === 1024 && link === "none" ? `${SHOTS}/1024-dark-timeline-linknone.png` : "" }, async page => {
      const board = page.getByTestId("timeline-board");
      const text = await board.innerText();
      assert.doesNotMatch(text, /none queued/i, text);
      for (const bucket of ["active", "coming"]) {
        const tile = board.locator(`.tb-tile[data-bucket="${bucket}"]`);
        assert.equal((await tile.locator("b").innerText()).trim(), "—", `${bucket} count is a dash`);
        assert.ok(warm(await rgbOf(tile, "borderTopColor")), `${bucket} tile border is amber`);
        assert.ok(warm(await rgbOf(tile.locator("b"), "color")), `${bucket} count is amber`);
      }
      assert.match(await board.locator('.tb-tile[data-bucket="coming"]').innerText(), /status unknown/i);
      assert.match(await board.locator('.tb-tile[data-bucket="active"]').innerText(), /status unknown|Runner offline/i);
      assert.doesNotMatch(await page.locator(".shell-v2-header").innerText(), /\bIdle\b/i);
    });
  });
}

test("timeline, link up: real Coming note is kept", { skip }, async t => {
  await visit(t, { link: "connected", width: 1024, height: 800, url: "/?team=vibesquad&focus=1&agent=station%3Atimeline", wait: "timeline-board" }, async page => {
    const tile = page.getByTestId("timeline-board").locator('.tb-tile[data-bucket="coming"]');
    assert.equal(await tile.getAttribute("data-unknown"), null);
    assert.doesNotMatch(await tile.innerText(), /status unknown/i);
  });
});

test("phone 390, link none: the health dot has a visible word beside it", { skip }, async t => {
  await visit(t, { link: "none", width: 390, height: 844, shot: SHOTS ? `${SHOTS}/390-dark-phone-linknone.png` : "" }, async page => {
    const word = page.getByTestId("phone-health-word");
    assert.equal(await word.count(), 1);
    assert.match((await word.innerText()).trim(), /Reconnecting|Offline|Unknown/i);
    assert.ok(warm(await rgbOf(word, "color")), "word is amber");
  });
});

test("phone 390, link up: no extra word (healthy)", { skip }, async t => {
  await visit(t, { link: "connected", width: 390, height: 844 }, async page => {
    assert.equal(await page.getByTestId("phone-health-word").count(), 0);
  });
});

test("Decision Desk: a staged answer hidden by the project filter shows the hidden-answers hint", { skip }, async t => {
  await visit(t, { link: "connected", asks: 1, wait: "", shell: "v1", url: "/?team=vibesquad", workTimeoutMs: 120_000 }, async page => {
    await page.getByTestId("boring-decisions-nav").click();
    await page.getByTestId("boring-decision-lean-ny-000000000000000001").click();
    assert.equal(await page.getByTestId("boring-decision-send-btn").count(), 1, "answer staged");
    await page.getByTestId("boring-decision-pill-vibesquad").click();
    const bar = page.getByTestId("boring-decision-bar");
    await bar.waitFor();
    assert.match(await bar.innerText(), /1 queued answer hidden by filter/);
    await page.getByTestId("boring-decision-pill-vibesquad").click();
    assert.doesNotMatch(await bar.innerText(), /hidden by filter/, "hint clears when the project is shown again");
  });
});
