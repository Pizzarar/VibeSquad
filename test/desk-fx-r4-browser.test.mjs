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
async function visit(t, { link = "none", width = 1440, height = 900, asks = 0, leave = true, shot = "" }, body) {
  const items = Array.from({ length: asks }, (_, i) => ask(i + 1));
  const events = link === "none" ? [] : [{ kind: link }];
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width, height }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.firstRunDone","1");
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
      url: baseUrl + "/?team=vibesquad&focus=1",
    });
    if (width > 500) await page.getByTestId("shell-v2-build-timeline").waitFor();
    await page.waitForTimeout(2500);
    await body(page);
    if (shot) await page.screenshot({ path: shot });
  });
}

const SHOTS = process.env.FX_R4_SHOTS || "";

for (const link of ["none", "disconnected"]) {
  test(`scheduler up, runner link ${link}: Active / Ready shows a dash, no 0 and no Ready claim`, { skip, timeout: 90_000 }, async t => {
    await visit(t, { link, shot: SHOTS && link === "disconnected" ? `${SHOTS}/1440-dark-up-linkdown.png` : "" }, async page => {
      const count = page.getByTestId("shell-v2-build-slices-count");
      await count.waitFor();
      assert.equal((await count.innerText()).trim(), "—");
      assert.equal(await count.getAttribute("data-unknown"), "true");
      const overview = await page.getByTestId("shell-v2-build-overview").innerText();
      assert.doesNotMatch(overview, /Active \/ Ready\s*0/);
      assert.doesNotMatch(overview.replace("Active / Ready", ""), /\bReady\b|\bQueued\b/, "no scheduler Ready claim under unknown status");
      { const tl = await page.getByTestId("shell-v2-build-timeline").innerText(); assert.doesNotMatch(tl, /\bQueued\b|\bBuilding\b|\d+ ready/, tl); }
    });
  });
}

test("scheduler up, runner link up: real count and Ready labels", { skip, timeout: 90_000 }, async t => {
  await visit(t, { link: "connected" }, async page => {
    const count = page.getByTestId("shell-v2-build-slices-count");
    assert.equal((await count.innerText()).trim(), "2");
    assert.match(await page.getByTestId("shell-v2-build-overview").innerText(), /Ready/);
  });
});

test("Keep building failure reads as an action: one Retry cue", { skip, timeout: 90_000 }, async t => {
  await visit(t, { link: "connected", leave: false }, async page => {
    const retry = page.getByRole("button", { name: /Keep building unavailable · Retry/ });
    assert.equal(await retry.count(), 1);
    assert.equal(await page.getByText(/Retry/).count(), 1, "one Retry word on screen");
  });
});

test("Build-flow cards carry no 'Gated' tag (gated nodes present)", { skip, timeout: 90_000 }, async t => {
  await visit(t, { link: "connected", asks: 2 }, async page => {
    const nodes = await page.getByTestId("shell-v2-build-node-gated").all();
    assert.ok(nodes.length > 0, "fixture must render gated nodes");
    for (const node of nodes) assert.doesNotMatch(await node.innerText(), /Gated/);
  });
});

test("phone 390: health dot carries a label", { skip, timeout: 90_000 }, async t => {
  await visit(t, { link: "none", width: 390, height: 844, shot: SHOTS ? `${SHOTS}/390-dark-amber-dot.png` : "" }, async page => {
    const dot = page.getByTestId("phone-health-dot");
    assert.equal(await dot.count(), 1);
    assert.ok((await dot.getAttribute("aria-label")).length > 0, "dot has an aria-label");
    assert.equal(await dot.getAttribute("aria-label"), await dot.getAttribute("title"));
  });
});
