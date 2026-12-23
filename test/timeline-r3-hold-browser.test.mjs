import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// H1 (hub113): ShellV2Timeline must resolve the Hold card target from the view the owner is actually looking at.
// With Waves saved (vs.timeline.view.v2="waves") and final-mock skin on, selecting `tile-sizing` in the Gantt must
// move Hold card from `quiet-fold-rule` to `tile-sizing`, and clicking Hold card must POST w-tile to /scheduler/hold.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const AGENTS = [
  { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
  { provider: "claude", cwd: "/workspace/project", id: "rn-desklead", title: "Desk lead", status: "idle", labels: { team: "vibesquad", lane: "desk", role: "lead" } },
  { provider: "claude", cwd: "/workspace/project", id: "rn-run1", title: "Desk1 · quiet-fold-rule", status: "running", labels: { team: "vibesquad", lane: "desk", role: "worker", job: "quiet-fold-rule" } },
  { provider: "claude", cwd: "/workspace/project", id: "rn-run2", title: "Desk2 · tile-sizing", status: "running", labels: { team: "vibesquad", lane: "desk", role: "worker", job: "tile-sizing" } },
];
const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "desk", name: "Desk Redesign" }, { id: "art", name: "Art direction" }] }];
const WORK = [
  { workId: "w-quiet", project: "vibesquad", lane: "desk", state: "active", nextAction: "quiet-fold-rule", dispatch: { attempts: [{ agentId: "rn-run1" }] } },
  { workId: "w-tile", project: "vibesquad", lane: "desk", state: "active", nextAction: "tile-sizing", dispatch: { attempts: [{ agentId: "rn-run2" }] } },
  { workId: "w-palette", project: "vibesquad", lane: "art", state: "queued", nextAction: "Palette swap" },
];

async function waitForHold(holds, count, timeoutMs = 5000) {
  const start = Date.now();
  while (holds.length < count && Date.now() - start < timeoutMs) await new Promise(r => setTimeout(r, 25));
}

async function visit(t, { init = "" }, body) {
  const holds = [];
  const status = { projects: { vibesquad: { waveNumber: 1 } }, work: WORK, laneNext: {}, promises: [] };
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      defaultTimeout: 8000,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.theme","dark");${init}
        window.EventSource = class { constructor(){ setTimeout(()=>{this.onopen&&this.onopen(); this.onmessage({data:JSON.stringify({kind:"connected"})}); this.onmessage({data:JSON.stringify({kind:"roster",agents:${JSON.stringify(AGENTS)}})});},50);} close(){} addEventListener(){} };`,
      routeHandlers: [
        [url => new URL(url).pathname.startsWith("/api/") || new URL(url).pathname.startsWith("/__vibesquad/"), r => {
          const u = new URL(r.request().url());
          if (u.pathname.endsWith("/scheduler/hold") && r.request().method() === "POST") {
            holds.push(r.request().postDataJSON?.() ?? JSON.parse(r.request().postData() || "{}"));
            return r.fulfill({ json: { ok: true } });
          }
          if (r.request().method() !== "GET" && r.request().method() !== "HEAD") return r.fulfill({ status: 405, json: { error: "unexpected write" } });
          if (u.pathname.endsWith("/api/teams")) return r.fulfill({ json: { teams, folders: [] } });
          if (u.pathname.endsWith("/__vibesquad/first-run/status")) return r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } });
          if (u.pathname.endsWith("/__vibesquad/health")) return r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } });
          if (u.pathname.endsWith("/__vibesquad/runner/status")) return r.fulfill({ json: { enabled: true } });
          if (u.pathname.endsWith("/scheduler/status")) return r.fulfill({ json: status });
          if (u.pathname.endsWith("/proposals/stages")) return r.fulfill({ json: { ok: true, stages: {} } });
          if (u.pathname.endsWith("/proposals/find")) return r.fulfill({ json: { ok: true, items: [] } });
          if (u.pathname.endsWith("/inbox")) return r.fulfill({ json: { ok: true, cards: [] } });
          if (u.pathname.endsWith("/bugs/hits")) return r.fulfill({ json: { ok: true, hits: [], more: 0 } });
          if (u.pathname.endsWith("/decisions")) return r.fulfill({ json: { items: [] } });
          if (u.pathname.endsWith("/leave")) return r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: true }] } });
          if (u.pathname.endsWith("/return")) return r.fulfill({ json: { projects: [] } });
          if (u.pathname.endsWith("/log")) return r.fulfill({ json: [] });
          return r.fulfill({ json: { ok: true } });
        }],
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
      url: `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`,
    });
    await body(page, holds);
  });
}

test("H1: with Waves saved and final-mock skin on, selecting tile-sizing in Gantt holds w-tile", { skip, timeout: 90_000 }, async t => {
  await visit(t, { init: 'localStorage.setItem("vs.timeline.view.v2","waves");localStorage.setItem("vs.skin","final-mock");' }, async (page, holds) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor();
    const tileRow = gantt.locator('.fg-row[data-feature="work:w-tile"]');
    await tileRow.waitFor();

    const menu = page.locator(".shell-v2-cockpit-menu > summary");
    const name = page.getByTestId("shell-v2-hold-card-name");
    await menu.click();
    await name.waitFor();
    const before = await name.innerText();
    assert.match(before, /quiet-fold-rule/, `initial auto-selected card should be quiet-fold-rule, got: ${before}`);
    await menu.click();

    await tileRow.click();
    await menu.click();
    await page.waitForFunction(() => /tile-sizing/.test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""), null, { timeout: 5000 });
    const holdCard = page.getByTestId("shell-v2-hold-card");
    assert.equal(await holdCard.isDisabled(), false);
    assert.match(await holdCard.getAttribute("aria-label"), /tile-sizing/);
    await holdCard.click();

    await waitForHold(holds, 1);
    assert.equal(holds.length, 1, "expected exactly one /scheduler/hold request");
    assert.equal(holds[0].workId, "w-tile", `expected Hold card to hold w-tile, got ${JSON.stringify(holds[0])}`);
  });
});

test("H1 (skin off): Waves pick does not override a later Features pick", { skip, timeout: 90_000 }, async t => {
  await visit(t, { init: 'localStorage.setItem("vs.timeline.view.v2","waves");' }, async (page, holds) => {
    const quietCard = page.locator('[data-timeline-card="work:w-quiet"]').first();
    await quietCard.waitFor();
    await quietCard.click();

    const menu = page.locator(".shell-v2-cockpit-menu > summary");
    const name = page.getByTestId("shell-v2-hold-card-name");
    await menu.click();
    await page.waitForFunction(() => /quiet-fold-rule/.test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""));
    await menu.click();

    await page.getByRole("group", { name: "Timeline view" }).getByRole("button", { name: "Features" }).click();
    const fx = page.getByTestId("feature-timeline");
    await fx.waitFor();
    await fx.locator('.fx-row[data-feature="work:w-tile"] .fx-name').click();

    await menu.click();
    await page.waitForFunction(() => /tile-sizing/.test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""), null, { timeout: 5000 });
    await page.getByTestId("shell-v2-hold-card").click();

    await waitForHold(holds, 1);
    assert.equal(holds.length, 1);
    assert.equal(holds[0].workId, "w-tile", `expected Hold card to hold w-tile after switching Waves -> Features, got ${JSON.stringify(holds[0])}`);
  });
});

test("H1 (skin off): Waves pick does not override a later Board pick", { skip, timeout: 90_000 }, async t => {
  await visit(t, { init: 'localStorage.setItem("vs.timeline.view.v2","waves");' }, async (page, holds) => {
    const quietCard = page.locator('[data-timeline-card="work:w-quiet"]').first();
    await quietCard.waitFor();
    await quietCard.click();

    await page.getByRole("group", { name: "Timeline view" }).getByRole("button", { name: "Board" }).click();
    const board = page.getByTestId("timeline-board");
    await board.waitFor();
    await board.locator('[data-item="work:w-palette"]').click();

    const menu = page.locator(".shell-v2-cockpit-menu > summary");
    await menu.click();
    await page.waitForFunction(() => /Palette swap/.test(document.querySelector('[data-testid="shell-v2-hold-card-name"]')?.textContent ?? ""), null, { timeout: 5000 });
    await page.getByTestId("shell-v2-hold-card").click();

    await waitForHold(holds, 1);
    assert.equal(holds.length, 1);
    assert.equal(holds[0].workId, "w-palette", `expected Hold card to hold w-palette after switching Waves -> Board, got ${JSON.stringify(holds[0])}`);
  });
});
